/**
 * composites.ts — decision-ready ANSWER endpoints. The reason an agent pays us
 * instead of stitching free APIs itself:
 *
 *   GET /vet?chain=base&address=0x…   →  $0.02
 *     "Should my agent touch this token?" Market data + contract security in ONE
 *     call, verdict-first: clear / caution / avoid, with reasons.
 *
 *   GET /brief?symbol=BTC             →  $0.02
 *     "What's the market regime right now?" Spot + 24h move + perp funding/OI +
 *     fear&greed in ONE call, verdict-first: risk_on / risk_off / neutral.
 *
 * Design rule: VERDICT FIRST, small flat JSON. The buyer is an LLM agent that
 * pays for its own inference — every token it spends parsing us is its money.
 * One $0.02 answer beats three free calls + signup walls + rate limits + the
 * reasoning tokens to merge them.
 *
 * SECURITY: same allowlist/regex validation as the underlying modules; both
 * sub-fetches run in parallel; no user input reaches any URL unvalidated.
 */
import { Router, type Request, type Response } from "express";
import { cryptoPrice, fearGreed } from "./data.js";
import { tokenSnapshot, serve } from "./crypto.js";
import { safetyReport, validateSafety, SAFETY_CHAINS } from "./safety.js";
import { derivsSnapshot } from "./derivs.js";
import { liquidityTrend, track as trackLiquidity } from "./history.js";
import { getReceiveAddress } from "./wallet.js";
import { priceToUsd } from "./stats.js";
import { empiricalRisk } from "./calibration.js";
import { rawRows } from "./record.js";
import { washReport } from "./wash.js";
import { price } from "./prices.js";

const NETWORK = (process.env.NETWORK?.trim() || "eip155:84532") as `${string}:${string}`;
// PRICING (revised 2026-08-11). Flat $0.01 across 23 endpoints priced the one thing nobody else
// can reproduce the same as a BTC quote. /vet carries the survival model: a calibrated 6h
// probability validated walk-forward at AUC 0.954, against free alternatives that ship the
// inverted heuristic. Commodity feeds (price, stock, markets, weather, ETF flows) stay at $0.01
// because free substitutes exist and charging more there just loses the call.
// Sanity check on $0.05: an agent screening 10 candidates per entry spends $0.50 a position, which
// on a $500 position is 0.10% — under the swap fee it is already paying to enter.
// The MCP catalog has advertised /vet at $0.05 since launch, so this also ends a real mismatch
// between the quoted price and the charged one.
export const PRICE_VET = price("PRICE_VET");
export const PRICE_VERDICT = price("PRICE_VERDICT");
export const PRICE_BRIEF = price("PRICE_BRIEF");

const SYMBOL_RE = /^[A-Z0-9-]{1,12}$/;

// ─── Pre-paywall validators (400 before charge) ─────────────────────────────
export function validateVet(q: Record<string, any>): string | null {
  return validateSafety(q); // same contract: EVM chain allowlist + address required
}
export function validateVerdict(q: Record<string, any>): string | null {
  return validateSafety({ ...q, address: q.tokenAddress ?? q.address });
}
export function validateBrief(q: Record<string, any>): string | null {
  const s = String(q.symbol ?? "BTC").toUpperCase().trim();
  if (!SYMBOL_RE.test(s)) return "invalid symbol (1-12 chars A-Z 0-9 -)";
  return null;
}

// ─── /vet — one-call token due diligence ────────────────────────────────────
const WASH_BUDGET_MS = Number(process.env.VET_WASH_BUDGET_MS || 6000);
export async function vetToken(chainKey: string, address: string) {
  // Who actually makes the volume (src/wash.ts). Base/Ethereum only, and capped at WASH_BUDGET_MS
  // so a slow public RPC can never make the flagship route slow: past the cap /vet simply answers
  // without it and says so.
  const washChain = chainKey === "base" ? "base" : chainKey === "eth" || chainKey === "ethereum" ? "eth" : null;
  const washP: Promise<any> = washChain
    ? Promise.race([
        washReport(washChain, address).then(
          (r) => r ?? { verdict: "not_checked", reason: "no readable DEX pool for this token" },
          (e) => ({
            verdict: "not_checked",
            reason: `on-chain swap read failed: ${String(e?.message ?? e).replace(/https?:\/\/\S+/g, "<url>").slice(0, 120)}`,
          }),
        ),
        new Promise((r) => setTimeout(() => r("timeout"), WASH_BUDGET_MS)),
      ])
    : Promise.resolve(null);
  let marketFailed = false; // a fetch error (usually a 429) is not the same as "no pair exists"
  const [market, security, washRaw] = await Promise.all([
    tokenSnapshot(address, undefined, chainKey).catch(() => { marketFailed = true; return null; }),
    safetyReport(chainKey, address).catch(() => null),
    washP,
  ]);
  const wash = washRaw && washRaw !== "timeout" && washRaw.verdict !== "not_checked" ? washRaw : null;
  if (!market && !security) return null;

  const why: string[] = [];
  let verdict: "clear" | "caution" | "avoid" = "clear";

  // Security dominates: a honeypot with great liquidity is still a honeypot.
  if (security) {
    if (security.verdict === "danger") verdict = "avoid";
    else if (security.verdict === "warning") verdict = "caution";
    why.push(...security.red_flags.map((f: string) => `security: ${f}`));
    // Static vs live-simulation disagreement must never read as "clear".
    // For an established token the sell simulation settles a static/dynamic disagreement (rugcal.ts),
    // so it is noted but does not pull the verdict to caution. For a fresh launch it still does.
    const establishedTok = (security as any)?.survival?.population === "established";
    if (security.needs_review && !establishedTok) {
      if (verdict === "clear") verdict = "caution";
      why.push("security: static and live-sim checks disagree — treat as unverified");
    } else if (security.needs_review) {
      why.push("note: static and live-sim checks disagree; the sell simulation passed on an established token");
    }
  } else {
    verdict = "caution";
    why.push("security: no contract report available — treat as unverified");
  }

  // Market sanity on top.
  const liq = market?.liquidity_usd ?? null;
  if (liq !== null && liq < 10_000) {
    if (verdict === "clear") verdict = "caution";
    why.push(`market: thin liquidity ($${Math.round(liq).toLocaleString()})`);
  }
  const vol = market?.volume_24h ?? null;
  if (vol !== null && liq !== null && liq > 0 && vol / liq > 20) {
    if (verdict === "clear") verdict = "caution";
    why.push("market: 24h volume >20x liquidity — churn/wash pattern");
  }
  if (!market) why.push(marketFailed ? "market: data source busy (rate-limited), retry in a minute" : "market: no DEX pair found");
  if (wash?.verdict === "likely_wash") {
    if (verdict === "clear") verdict = "caution";
    why.push(`volume: likely fake — ${wash.reasons.join("; ")}`);
  } else if (wash?.verdict === "suspicious") {
    why.push(`volume: concentrated — ${wash.reasons.join("; ")}`);
  }

  // Live liquidity trend (our self-collected series). A pool whose liquidity is
  // draining is a rug/exit in progress even when the contract looks clean —
  // this is the signal no static check and no free API can give.
  trackLiquidity(chainKey, address); // ensure we keep collecting for next time
  const liqTrend = liquidityTrend(chainKey, address);
  if (liqTrend) {
    const chg = liqTrend.change_pct_1h ?? liqTrend.change_pct_window;
    if (liqTrend.verdict === "draining_fast") {
      verdict = "avoid";
      why.push(`liquidity: draining fast (${chg}% over ${liqTrend.window_minutes}m) — possible rug in progress`);
    } else if (liqTrend.verdict === "draining") {
      if (verdict === "clear") verdict = "caution";
      why.push(`liquidity: trending down (${chg}% over ${liqTrend.window_minutes}m)`);
    }
  }

  // Confidence: how much of the picture we actually had.
  const confidence = market && security ? "high" : "low";
  if (verdict === "clear" && why.length === 0) why.push("no red flags across contract security, live simulation, and liquidity trend");

  return {
    verdict, // clear | caution | avoid — read this first
    confidence,
    why,
    token: security?.token ?? market?.token ?? null,
    chain: chainKey,
    address: address.toLowerCase(),
    market: market
      ? {
          price_usd: market.price_usd,
          liquidity_usd: market.liquidity_usd,
          volume_24h: market.volume_24h,
          change_24h_pct: market.price_change_pct?.h24 ?? null,
          dex: market.dex,
        }
      : null,
    // THE HEADLINE NUMBER. A calibrated probability with a horizon and a published out-of-sample hit
    // rate, not a points total. Read this before `verdict`: the verdict is a three-way bucket, this
    // is the actual estimate, and `observed_at_this_confidence` says what happened to the tokens we
    // previously scored in the same band.
    survival: (security as any)?.survival ?? null,
    security: security
      ? {
          risk_score: security.risk_score,
          needs_review: security.needs_review,
          confidence: security.confidence,
          red_flags: security.red_flags,
          simulation: security.simulation,
          details: security.details,
        }
      : null,
    liquidity_trend: liqTrend, // null until we've collected enough history
    // Is the volume real? Full report at /token/wash/:address. null = unsupported chain or the
    // check did not finish inside its time budget.
    volume_authenticity: wash
      ? { verdict: wash.verdict, wash_score: wash.wash_score ?? null, metrics: wash.metrics ?? null, window_hours: wash.window_hours, swaps_analyzed: wash.swaps_analyzed }
      : washRaw === "timeout"
        ? { verdict: "not_checked", reason: "on-chain swap read exceeded the time budget" }
        : washRaw ?? null,
    // WHAT ACTUALLY HAPPENED to the tokens we scored like this one. This is the part of the answer
    // that is not an opinion: it is measured from our own graded history, so it holds even while
    // the hand-tuned verdict above is miscalibrated — and it is the one thing a competitor cannot
    // reproduce on demand, because grading costs months of elapsed time.
    empirical: empiricalRisk(rawRows(), security?.risk_score ?? null),
    proof: "/track-record", // free: this exact scorer graded against real outcomes
    as_of: new Date().toISOString(),
  };
}

// ─── /verdict — the token verdict, graded ────────────────────────────────────
// Research 2026-11-30 (data/demand_gaps.json): the top-earning x402 seller on Base sells a $0.02
// "token verdict" (a grade plus a one-liner) and was paid by ~270 small wallets in a single hour.
// Agents want the short answer. This is /vet's full engine reduced to a letter grade, one honest
// sentence and the three reasons that drove it, at half that price. The grade is a fixed mapping
// from /vet's evidence, never an opinion layered on top:
//   F  avoid (honeypot, scam flag, draining liquidity, or a fresh launch in the band that rugged ~95%)
//   D  caution on a fresh launch (more than half of fresh Base launches rugged within 6h)
//   C  caution on an established token, or too little data to judge
//   B  clear, but with a softer flag (e.g. mintable, LP unlocked) or part of the picture missing
//   A  clear with full data and no flags at all
export async function tokenVerdict(chainKey: string, address: string) {
  const v: any = await vetToken(chainKey, address);
  return v ? verdictFromVet(v) : null;
}
/** /vet's result reduced to the graded short answer (also shown by the free /demo/vet). */
export function verdictFromVet(v: any) {
  const surv = v.survival ?? null;
  const fresh = surv?.population === "fresh launch";
  const p = typeof surv?.p_rug === "number" ? surv.p_rug : null;
  const sym = v.token?.symbol ? `${v.token.symbol}` : "This token";
  let grade: "A" | "B" | "C" | "D" | "F";
  let oneLiner: string;
  if (v.verdict === "avoid") {
    grade = "F";
    oneLiner = v.security?.simulation?.is_honeypot ? `${sym} is a honeypot: it can be bought but not sold.` :
      fresh && p != null && p >= 0.7 ? `${sym} is a fresh launch in the band where ${surv?.observed_at_this_confidence?.rugged_pct ?? 95}% of tokens rugged within 6 hours.` :
      `${sym} fails the safety check: ${String(v.why?.[0] ?? "see reasons").replace(/^\w+: /, "")}.`;
  } else if (v.verdict === "caution") {
    grade = fresh ? "D" : "C";
    const band = surv?.observed_at_this_confidence;
    oneLiner = fresh
      ? band?.rugged_pct != null
        ? `${sym} is a fresh launch with no hard red flag yet, but ${Math.round(band.rugged_pct)}% of launches we scored like this rugged within 6 hours.`
        : `${sym} is a fresh launch with no hard red flag yet, but more than half of fresh Base launches rugged within 6 hours.`
      : `${sym} has a warning: ${String(v.why?.[0] ?? "part of the picture is missing").replace(/^\w+: /, "")}.`;
  } else {
    const notes = (v.why ?? []).filter((w: string) => !/^no red flags/.test(w)).map((w: string) => w.replace(/^\w+: /, ""));
    grade = v.confidence === "high" && !notes.length ? "A" : "B";
    oneLiner = v.confidence !== "high"
      ? `${sym} shows no hard red flags, but part of the data was unavailable.`
      : notes.length
        ? `${sym} can be sold and taxes are normal, but note: ${notes.slice(0, 2).join("; ")}.`
        : `${sym} passes: it can be sold, taxes are normal, and liquidity is not draining.`;
  }
  return {
    grade,
    one_liner: oneLiner,
    verdict: v.verdict,
    confidence: v.confidence,
    reasons: (v.why ?? []).slice(0, 3),
    token: v.token,
    chain: v.chain,
    address: v.address,
    rug_risk_6h: fresh ? { p_rug: p != null ? Math.round(p * 1000) / 1000 : null, observed_at_this_confidence: surv?.observed_at_this_confidence ?? null } : { applicable: false, reason: "established token" },
    metrics: v.market ? { price_usd: v.market.price_usd, liquidity_usd: v.market.liquidity_usd, volume_24h: v.market.volume_24h, change_24h_pct: v.market.change_24h_pct } : null,
    can_sell: v.security?.simulation ? !v.security.simulation.is_honeypot : null,
    sell_tax_pct: v.security?.simulation?.sell_tax_pct ?? null,
    grading: "A clear with no flags, B clear with a soft flag or partial data, C caution (established), D caution (fresh launch), F avoid. Same engine as /vet; the full evidence is at /vet.",
    full_report: `/vet?chain=${v.chain}&address=${v.address}`,
    disclaimer: "Not financial advice.",
    as_of: v.as_of,
  };
}

// ─── /brief — one-call market regime read ───────────────────────────────────
export async function marketBrief(symbol: string) {
  const sym = symbol.toUpperCase().trim();
  const [spot, derivs, fng] = await Promise.all([
    cryptoPrice(sym).catch(() => null),
    derivsSnapshot(sym.replace(/-USD$/, "")).catch(() => null),
    fearGreed().catch(() => null),
  ]);
  if (!spot && !derivs) return null;

  const why: string[] = [];
  let score = 0; // >0 risk_on, <0 risk_off

  const chg = derivs?.change_24h_pct ?? null;
  if (chg !== null) {
    score += chg > 2 ? 1 : chg < -2 ? -1 : 0;
    why.push(`24h move ${chg > 0 ? "+" : ""}${chg}%`);
  }
  const fundAnn = derivs?.funding?.annualized_pct ?? null;
  if (fundAnn !== null) {
    if (derivs?.signal === "crowded_long") { score -= 1; why.push(`funding ${fundAnn}% annualized — longs crowded (squeeze risk)`); }
    else if (derivs?.signal === "crowded_short") { score += 1; why.push(`funding ${fundAnn}% annualized — shorts crowded (squeeze fuel up)`); }
    else why.push(`funding ${fundAnn}% annualized — balanced`);
  }
  if (fng?.value != null) {
    score += fng.value >= 70 ? -1 : fng.value <= 30 ? 1 : 0; // contrarian read
    why.push(`sentiment ${fng.value}/100 (${fng.label})`);
  }

  const regime: "risk_on" | "risk_off" | "neutral" = score >= 2 ? "risk_on" : score <= -2 ? "risk_off" : "neutral";

  return {
    regime, // read this first
    symbol: sym.replace(/-USD$/, ""),
    why,
    price_usd: spot?.price_usd ?? derivs?.mark_price ?? null,
    change_24h_pct: chg,
    derivatives: derivs
      ? { funding_annualized_pct: fundAnn, open_interest_usd: derivs.open_interest?.usd ?? null, positioning: derivs.signal }
      : null,
    sentiment: fng ?? null,
    as_of: new Date().toISOString(),
  };
}

// ─── Router ─────────────────────────────────────────────────────────────────
export const compositesRouter: Router = Router();

compositesRouter.get("/vet", (req: Request, res: Response) => {
  const chain = String(req.query.chain ?? "base").toLowerCase().trim();
  const address = String(req.query.address ?? "");
  return serve(res, "GET /vet", priceToUsd(PRICE_VET), address.slice(0, 12), () => vetToken(chain, address));
});

// Search-named entry points to the same engine. Bazaar search (hybrid keyword + semantic) ranks a
// resource by whether the query words appear in its URL and the start of its description: on
// 2026-12-01 every top result for "honeypot" and "rug check" had them in the path
// (/honeypot-check, /rug-check), and /vet or /verdict matched neither. Same answer as /verdict.
export const VERDICT_ALIASES: { path: string; description: string }[] = [
  { path: "/rug-check", description: "Rug check for any token before you buy: rug pull risk grade A to F, honeypot test (can it be sold), sell tax and a one-line verdict. Base, EVM chains and Solana. Live buy/sell simulation, contract checks, liquidity-drain trend and a rug model whose avoid band rugged 95% out of time. $0.01, no API key." },
  { path: "/honeypot-check", description: "Honeypot check: can this token be sold after you buy it? Live sell simulation, sell tax, plus rug pull risk grade A to F and a one-line verdict. Base, EVM chains and Solana. $0.01 per check, no API key, pay with x402." },
  { path: "/token-safety", description: "Token safety check: is this token safe to buy? Grade A to F for rug pull and honeypot risk, can_sell from a live simulation, sell tax, 6h rug probability for fresh launches. Base, EVM chains and Solana. $0.01, no API key." },
  { path: "/scam-check", description: "Scam token check: is this token a scam, rug pull or honeypot? Grade A to F with the reasons, live sell test, sell tax and a one-line answer. Base, EVM chains and Solana. $0.01 per check, no API key." },
  { path: "/token-verdict", description: "Token verdict: grade A to F and a one-line answer for any Base, EVM or Solana token (rug pull, honeypot, sell tax, liquidity). Built for trading bots to call before every swap. $0.01, no API key." },
];
for (const a of VERDICT_ALIASES) {
  compositesRouter.get(a.path, (req: Request, res: Response) => {
    const chain = String(req.query.chain ?? "base").toLowerCase().trim();
    const address = String(req.query.tokenAddress ?? req.query.address ?? "");
    return serve(res, `GET ${a.path}`, priceToUsd(PRICE_VERDICT), address.slice(0, 12), () => tokenVerdict(chain, address));
  });
}

compositesRouter.get("/verdict", (req: Request, res: Response) => {
  const chain = String(req.query.chain ?? "base").toLowerCase().trim();
  const address = String(req.query.tokenAddress ?? req.query.address ?? "");
  return serve(res, "GET /verdict", priceToUsd(PRICE_VERDICT), address.slice(0, 12), () => tokenVerdict(chain, address));
});

compositesRouter.get("/brief", (req: Request, res: Response) => {
  const symbol = String(req.query.symbol ?? "BTC");
  return serve(res, "GET /brief", priceToUsd(PRICE_BRIEF), symbol.toUpperCase().slice(0, 12), () => marketBrief(symbol));
});

// ─── x402 fragments + catalog (shapes match index.ts) ───────────────────────
function accept(price: string, description: string) {
  return {
    accepts: [{ scheme: "exact", price, network: NETWORK, payTo: getReceiveAddress() }],
    description,
    mimeType: "application/json",
  };
}

export const compositesRoutes = {
  "GET /vet": accept(PRICE_VET, "Flagship one-call token go/no-go: clear / caution / avoid with reasons, from a live buy/sell simulation, contract analysis, liquidity-drain trend, wash-trading check and a rug model fit on 3,354 graded launches. When it says avoid on a fresh launch, 95% of those tokens rugged within 6h on an out-of-time test of 1,007 tokens it never saw. It never calls a fresh launch safe (about 56% of them rug), and judges established tokens on their sell simulation and taxes. See /model."),
  "GET /verdict": accept(PRICE_VERDICT, "Token verdict: a letter grade (A to F) and a one-line answer for any Base, EVM or Solana token, from a live buy/sell simulation, contract checks, liquidity trend and a rug model tested out of time. Includes can_sell, sell tax, 6h rug probability for fresh launches, and price/liquidity/volume. Not financial advice."),
  ...Object.fromEntries(VERDICT_ALIASES.map((a) => [`GET ${a.path}`, accept(PRICE_VERDICT, a.description)])),
  "GET /brief": accept(PRICE_BRIEF, "One-call market regime brief: spot + funding/OI + sentiment → risk_on/risk_off verdict"),
};

export const compositesCatalog = [
  {
    route: "GET /vet",
    price: PRICE_VET,
    params: "?chain=base&address=0x…",
    desc: "FLAGSHIP ANSWER — one-call token go/no-go: fuses market + composite rug score (static + live buy/sell simulation + serial-rugger) + our self-collected liquidity-drain trend → clear/caution/avoid with reasons. Replaces 4+ lookups and the reasoning to merge them.",
  },
  {
    route: "GET /verdict",
    price: PRICE_VERDICT,
    params: "?tokenAddress=0x…&chain=base",
    desc: "Token verdict: grade A–F + one line, from the same engine as /vet. Base, EVM chains and Solana.",
  },
  ...VERDICT_ALIASES.map((a) => ({ route: `GET ${a.path}`, price: PRICE_VERDICT, params: "?tokenAddress=0x…&chain=base", desc: a.description.split(":")[0] + " (same engine as /verdict)." })),
  {
    route: "GET /brief",
    price: PRICE_BRIEF,
    params: "?symbol=BTC",
    desc: "ANSWER endpoint — market regime in one call: risk_on/risk_off/neutral + reasons (spot, funding, OI, sentiment)",
  },
];

export { SAFETY_CHAINS };
