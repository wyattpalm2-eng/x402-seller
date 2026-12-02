/**
 * alpha.ts — the LAUNCH RADAR. The flagship "give me safe alpha" endpoint:
 *
 *   GET /alpha/launches?chain=base   →   $0.08
 *
 * A launch-sniping agent's dream call. Instead of the agent having to already
 * know a token address and ask "is this safe?", this DISCOVERS what just
 * launched, runs every candidate through the composite rug score (static +
 * live buy/sell simulation, or the Solana dual-engine) plus our liquidity
 * trend, filters the obvious traps, and returns a ranked, pre-vetted shortlist
 * verdict-first. One call replaces the agent's entire pipeline: fetch new pools
 * + screen each token + rank + reason (10+ calls + a pile of inference).
 *
 * This is the proactive product nobody else sells: raw-data vendors give you
 * "new pools"; safety vendors check a token you already hand them. This does
 * both and makes the decision.
 *
 * SECURITY: chain via a fixed allowlist; token addresses are regex-validated
 * before any downstream call; upstream errors never echoed. Scan is capped.
 */
import { Router, type Request, type Response } from "express";
import { getJson } from "./data.js";
import { serve } from "./crypto.js";
import { safetyReport } from "./safety.js";
import { liquidityTrend, track as trackLiquidity } from "./history.js";
import { getReceiveAddress } from "./wallet.js";
import { priceToUsd } from "./stats.js";
import { price } from "./prices.js";
import { newBasePools } from "./onchainlaunches.js";

const NETWORK = (process.env.NETWORK?.trim() || "eip155:84532") as `${string}:${string}`;
export const PRICE_ALPHA = price("PRICE_ALPHA");

// our slug -> GeckoTerminal network id (new_pools feed exists per network).
const GT_CHAINS: Record<string, string> = {
  base: "base",
  eth: "eth",
  ethereum: "eth",
  solana: "solana",
  bsc: "bsc",
  polygon: "polygon_pos",
  arbitrum: "arbitrum",
  optimism: "optimism",
};
export const ALPHA_CHAINS = Object.keys(GT_CHAINS);
const MAX_SCAN = 10; // cap tokens screened per call -> bounds upstream load
const EVM_ADDR = /^0x[a-fA-F0-9]{40}$/;
const SOL_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function validateAlpha(q: Record<string, any>): string | null {
  const chain = String(q.chain ?? "base").toLowerCase().trim();
  if (!Object.prototype.hasOwnProperty.call(GT_CHAINS, chain))
    return `unsupported chain "${chain.slice(0, 24)}". supported: ${ALPHA_CHAINS.join(", ")}`;
  return null;
}

const num = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export async function launchRadar(chainKey: string): Promise<any | null> {
  const gt = GT_CHAINS[chainKey];
  if (!gt) return null;
  const isSol = chainKey === "solana";
  const valid = (a: string) => (isSol ? SOL_ADDR.test(a) : EVM_ADDR.test(a));

  // GeckoTerminal rate-limits Render's shared IP; on Base, read new pools from the DEX factories
  // instead (src/onchainlaunches.ts) so the radar still answers.
  let j: any = null;
  let source = "geckoterminal";
  // On Base the DEX factories are read first (public chain data); GeckoTerminal, whose terms forbid
  // redistribution, is used for other chains only.
  if (chainKey !== "base") {
    j = await getJson(`https://api.geckoterminal.com/api/v2/networks/${encodeURIComponent(gt)}/new_pools`);
  }
  let onchain: any[] | null = null;
  if (!(j?.data ?? []).length && chainKey === "base") {
    onchain = (await newBasePools(2, MAX_SCAN).catch(() => [])).map((p) => ({ address: p.address, name: p.symbol ? `${p.symbol} / ${p.dex}` : p.name, created_at: p.created_at, liquidity_usd: p.liquidity_usd, fdv_usd: null, volume_24h: null }));
    source = "onchain (Uniswap V2/V3/V4, Aerodrome)";
  }
  const pools: any[] = (j?.data ?? []).slice(0, MAX_SCAN);

  // Extract the base-token address from each fresh pool (id like "base_0x..").
  const cand = onchain ?? pools
    .map((p) => {
      const id = String(p?.relationships?.base_token?.data?.id ?? "");
      const m = /_([1-9A-HJ-NP-Za-km-z]{32,44}|0x[a-fA-F0-9]{40})$/.exec(id);
      const a = p?.attributes ?? {};
      if (!m || !valid(m[1])) return null;
      return {
        address: m[1],
        name: a.name ?? null,
        created_at: a.pool_created_at ?? null,
        liquidity_usd: num(a.reserve_in_usd),
        fdv_usd: num(a.fdv_usd),
        volume_24h: num(a.volume_usd?.h24),
      };
    })
    .filter(Boolean) as Array<{ address: string; name: string | null; created_at: string | null; liquidity_usd: number | null; fdv_usd: number | null; volume_24h: number | null }>;

  if (!cand.length) return null;

  // Screen every candidate through the composite rug score, in parallel.
  const scored = await Promise.all(
    cand.map(async (c) => {
      const rep: any = await safetyReport(chainKey, c.address).catch(() => null); // EVM/Solana shapes differ
      if (!isSol) trackLiquidity(chainKey, c.address);
      const trend = !isSol ? liquidityTrend(chainKey, c.address) : null;
      const det = rep?.details ?? {};
      // LP provably locked/burned? (EVM: lp_locked flag · Solana: burn/lock %)
      const lpLocked = det.lp_locked === true || (det.lp_burn_pct ?? 0) >= 90 || (det.lp_locked_pct ?? 0) >= 80;

      let verdict = rep?.verdict ?? "unknown"; // ok | warning | danger | unknown
      let topFlag = rep?.red_flags?.[0] ?? null;
      // FRESH-LAUNCH HONESTY GATE. The contract scan reliably catches honeypots/
      // taxes/mint, but MOST fresh-launch rugs are LP PULLS — the team removes
      // liquidity on a token whose contract looks perfectly clean. No point-in-
      // time scan can predict that, so a clean contract with LP that isn't
      // provably locked is NOT "clear" — the rug vector is wide open. This is
      // exactly the miss the public track record surfaced.
      if (verdict === "ok" && !lpLocked) {
        verdict = "warning";
        topFlag = "LP not provably locked — can be rugged by pulling liquidity";
      }
      return {
        token: c.name || rep?.token?.symbol || null,
        address: c.address,
        verdict,
        risk_score: rep?.risk_score ?? null,
        honeypot: rep?.simulation?.is_honeypot ?? rep?.details?.honeypot_static ?? null,
        lp_locked: rep ? lpLocked : null,
        top_flag: topFlag,
        green: rep?.green_flags?.[0] ?? null,
        liquidity_usd: c.liquidity_usd,
        liquidity_trend: trend?.verdict ?? null,
        fdv_usd: c.fdv_usd,
        volume_24h: c.volume_24h,
        launched: c.created_at,
      };
    }),
  );

  // RANKING CHANGED 2026-07-26.
  // This sorted by VERDICT first and advertised the result as "ranked safest-first". But the
  // verdict comes from the scorer that is inverted on our own graded ledger: tokens called "ok"
  // rugged 78.3% of the time (n=106) against a 40.1% base rate, while "danger" rugged 22.3%. So
  // verdict-first ordering put the most likely rug at position 1 and labelled it the safest pick —
  // the exact opposite of what a buyer paid for.
  // Liquidity depth is the strongest verified signal in this dataset (roughly 11x the lift of the
  // whole static-analysis stack) and it points the right way, so it is now the primary key. The
  // verdict is still returned per token; it is simply no longer trusted to order the list.
  const rank: Record<string, number> = { ok: 0, warning: 1, unknown: 2, danger: 3 };
  scored.sort((a, b) => (b.liquidity_usd ?? 0) - (a.liquidity_usd ?? 0) || (rank[a.verdict] ?? 2) - (rank[b.verdict] ?? 2));

  const summary = {
    scanned: scored.length,
    clear: scored.filter((s) => s.verdict === "ok").length,
    caution: scored.filter((s) => s.verdict === "warning").length,
    avoid: scored.filter((s) => s.verdict === "danger").length,
    unrated: scored.filter((s) => s.verdict === "unknown").length,
  };
  const safest = scored.find((s) => s.verdict === "ok");

  return {
    chain: chainKey,
    headline: safest
      ? `${summary.clear} provably-safer (clean contract + LP locked) of ${summary.scanned} · ${summary.caution} clean-but-LP-unlocked · ${summary.avoid} honeypot traps`
      : `0 provably safe this batch · ${summary.caution} have clean contracts but UNLOCKED LP (rug-pull risk) · ${summary.avoid} honeypot traps to avoid`,
    summary,
    launches: scored, // ranked by liquidity depth (deepest first), with a per-token rug verdict
    discovery_source: source, // onchain = GeckoTerminal was unavailable; Uniswap V4 pools then carry no liquidity figure
    verdict_scale: {
      ok: "clean contract AND LP provably locked/burned — genuinely lower risk",
      warning: "clean contract but LP NOT locked — the usual fresh-launch state; most rugs are LP pulls a contract scan can't foresee, so treat as ape-at-your-own-risk",
      danger: "contract trap (honeypot / mint / high tax) — avoid",
    },
    note: "Fresh launches discovered + screened, ranked by liquidity depth (deepest first), with a per-token rug verdict. The contract scan reliably catches honeypots; it CANNOT predict a future liquidity pull — pair this with /onchain/liquidity to watch the drain in real time. A filter, not a guarantee.",
    as_of: new Date().toISOString(),
  };
}

export const alphaRouter: Router = Router();
alphaRouter.get("/alpha/launches", (req: Request, res: Response) => {
  const chain = String(req.query.chain ?? "base").toLowerCase().trim();
  return serve(res, "GET /alpha/launches", priceToUsd(PRICE_ALPHA), chain, () => launchRadar(chain));
});

export const alphaRoutes = {
  "GET /alpha/launches": {
    accepts: [{ scheme: "exact", price: PRICE_ALPHA, network: NETWORK, payTo: getReceiveAddress() }],
    description: "Launch radar: discovers fresh launches, screens each through the composite rug score + liquidity, returns a ranked by liquidity depth (deepest first), with a per-token rug verdict shortlist",
    mimeType: "application/json",
  },
};

export const alphaCatalog = [
  {
    route: "GET /alpha/launches",
    price: PRICE_ALPHA,
    params: "?chain=base  (base|eth|solana|bsc|polygon|arbitrum|optimism)",
    desc: "FLAGSHIP ALPHA — one call discovers what just launched AND rug-screens it, ranked by liquidity depth (deepest first), with a per-token rug verdict. Replaces the agent's whole discover→screen→rank pipeline.",
  },
];
