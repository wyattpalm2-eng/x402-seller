/**
 * The x402 seller scoreboard: who actually gets paid, and by whom.
 *
 * Every 12 hours this measures, for every Base seller in Coinbase's Bazaar and PayAI's discovery
 * index (trust.ts), the USDC it received over the last 48 hours: payments, distinct buyers, and
 * REPEAT buyers (3+ payments from the same wallet). Directory samplers pay thousands of sellers
 * once each; a buyer who comes back three times is a customer. That evidence powers:
 *
 *   /x402/recommend?q=<task>   which x402 service should my agent use for this?   $0.01
 *   /x402/leaderboard          the top sellers by repeat buyers, overall and by niche   FREE
 *
 * Research behind it (2026-11-24): the strongest repeat relationship visible on-chain was a buyer
 * paying a recommendation API thousands of times in a few days. Agents pay to decide whom to pay.
 *
 * Honesty rules, same as bazaar.ts: our own services are ranked by the same evidence as everyone
 * else's and flagged as ours; a seller we could not measure is reported as unmeasured, not as zero.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Router, type Request, type Response } from "express";
import { serve } from "./crypto.js";
import { priceToUsd } from "./stats.js";
import { getReceiveAddress } from "./wallet.js";
import { price } from "./prices.js";
import { getIndex, rpc, type Seller, type RouteSample } from "./trust.js";
import { blocksPerHour } from "./blocktime.js";
import { isSelfTestWallet } from "./selftests.js";

const NETWORK = (process.env.NETWORK?.trim() || "eip155:84532") as `${string}:${string}`;
export const PRICE_X402_RECOMMEND = price("PRICE_X402_RECOMMEND");

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const WINDOW_HOURS = 48;
const STEP = 48_000; // under the 50k-block eth_getLogs cap
const GROUP = 100; // wallets per OR-topic query
const OURS = getReceiveAddress().toLowerCase();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Stat = { payments: number; usdc: number; buyers: number; repeat_buyers: number; giant: boolean };
let BOARD: { at: number; window_hours: number; stats: Map<string, Stat>; measured: number; giants: number } | null = null;
let refreshing = false;

// ─── Durable board ───────────────────────────────────────────────────────────
// Measuring takes ~20 minutes of public-RPC reads, and Render restarts on every push (several a
// day), so an in-memory board rarely lived long enough to be served. A GitHub Action now measures
// every 12h and commits data/scoreboard.json; the server loads it at boot and re-reads the
// committed copy hourly. The server measures for itself only if that file is missing or stale.
const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "scoreboard.json");
const REMOTE = "https://raw.githubusercontent.com/wyattpalm2-eng/x402-seller/main/data/scoreboard.json";
const STALE_MS = 36 * 3600 * 1000;

/** Compact form: { wallet: [payments, usdc, buyers, repeat_buyers, giant 0|1] }. */
export function boardToJson() {
  if (!BOARD) return null;
  const stats: Record<string, [number, number, number, number, number]> = {};
  for (const [w, s] of BOARD.stats) stats[w] = [s.payments, s.usdc, s.buyers, s.repeat_buyers, s.giant ? 1 : 0];
  return { measured_at: new Date(BOARD.at).toISOString(), window_hours: BOARD.window_hours, measured: BOARD.measured, giants: BOARD.giants, stats };
}

function adopt(j: any, from: string): boolean {
  const at = Date.parse(j?.measured_at);
  if (!Number.isFinite(at) || !j?.stats || (BOARD && BOARD.at >= at)) return false;
  const stats = new Map<string, Stat>();
  for (const [w, a] of Object.entries<any>(j.stats)) stats.set(w, { payments: a[0], usdc: a[1], buyers: a[2], repeat_buyers: a[3], giant: !!a[4] });
  BOARD = { at, window_hours: j.window_hours, stats, measured: j.measured ?? stats.size, giants: j.giants ?? 0 };
  console.log(`[scoreboard] loaded ${stats.size} sellers measured ${j.measured_at} from ${from}`);
  return true;
}

function loadLocal() { try { adopt(JSON.parse(fs.readFileSync(FILE, "utf8")), "data/scoreboard.json"); } catch { /* no file yet */ } }
async function loadRemote() {
  try {
    const r = await fetch(REMOTE, { signal: AbortSignal.timeout(20_000) });
    if (r.ok) adopt(await r.json(), "GitHub");
  } catch { /* try again next hour */ }
}

// ─── Measurement ─────────────────────────────────────────────────────────────
export async function measure(): Promise<void> {
  const idx = getIndex();
  if (!idx || refreshing) return;
  refreshing = true;
  try {
    const wallets = [...idx.sellers.keys()];
    const bph = await blocksPerHour("base");
    const head = parseInt(await rpc("eth_blockNumber", []), 16) - 10;
    const start = head - WINDOW_HOURS * bph;
    const per = new Map<string, { n: number; usd: number; payers: Map<string, number> }>();
    const giants = new Set<string>();

    const scan = async (group: string[], a: number, b: number): Promise<void> => {
      if (!group.length) return;
      let logs: any[];
      try {
        logs = await rpc("eth_getLogs", [{ address: USDC, fromBlock: "0x" + a.toString(16), toBlock: "0x" + b.toString(16), topics: [TRANSFER, null, group.map((w) => "0x" + "0".repeat(24) + w.slice(2))] }]);
      } catch {
        await sleep(800);
        if (group.length > 1) { const h = group.length >> 1; await scan(group.slice(0, h), a, b); await scan(group.slice(h), a, b); return; }
        if (b - a > 6000) { const m = (a + b) >> 1; await scan(group, a, m); await scan(group, m + 1, b); return; }
        giants.add(group[0]); return; // one wallet overflowing a 6k-block slice: too busy to count here
      }
      for (const l of logs) {
        const v = parseInt(l.data, 16) / 1e6;
        if (v > 5) continue; // owner transfers, not x402 sales
        const to = "0x" + String(l.topics[2]).slice(-40);
        const from = "0x" + String(l.topics[1]).slice(-40);
        if (isSelfTestWallet(from)) continue; // our own Bazaar-listing test buys are not customers
        const p = per.get(to) ?? { n: 0, usd: 0, payers: new Map() };
        p.n++; p.usd += v; p.payers.set(from, (p.payers.get(from) ?? 0) + 1);
        per.set(to, p);
      }
      await sleep(250); // public RPC: be gentle
    };

    for (let i = 0; i < wallets.length; i += GROUP) {
      for (let b = start; b <= head; b += STEP) {
        await scan(wallets.slice(i, i + GROUP).filter((w) => !giants.has(w)), b, Math.min(b + STEP - 1, head));
      }
    }

    const stats = new Map<string, Stat>();
    for (const w of wallets) {
      const p = per.get(w);
      stats.set(w, {
        payments: p?.n ?? 0,
        usdc: Number((p?.usd ?? 0).toFixed(4)),
        buyers: p?.payers.size ?? 0,
        repeat_buyers: p ? [...p.payers.values()].filter((c) => c >= 3).length : 0,
        giant: giants.has(w),
      });
    }
    BOARD = { at: Date.now(), window_hours: WINDOW_HOURS, stats, measured: wallets.length, giants: giants.size };
  } catch (e) {
    console.error("[scoreboard] measure failed:", (e as Error)?.message ?? e);
  } finally {
    refreshing = false;
  }
}

export function startScoreboard(): void {
  loadLocal();
  void loadRemote();
  setInterval(() => void loadRemote(), 60 * 60 * 1000).unref?.();
  // Fallback only: measure here if the committed board is missing or the Action has stalled.
  const tick = () => { if (getIndex() && (!BOARD || Date.now() - BOARD.at > STALE_MS)) void measure(); };
  setTimeout(tick, 10 * 60 * 1000).unref?.();
  setInterval(tick, 60 * 60 * 1000).unref?.();
}

function trust(st: Stat | undefined): number {
  if (!st) return 0;
  if (st.giant) return 12; // too busy to count in a 6k-block slice: very high volume
  return 3 * Math.log1p(st.repeat_buyers) + 1.5 * Math.log1p(st.buyers) + 0.5 * Math.log1p(st.payments);
}

function evidence(st: Stat | undefined) {
  if (!BOARD) return { status: "measuring", note: "the 48h on-chain scoreboard is still being built after a restart" };
  if (!st) return { status: "unmeasured" };
  if (st.giant) return { status: "very_high_volume", note: "too many payments to count in our slices; read as a very busy seller" };
  return { status: "measured", window_hours: BOARD.window_hours, payments: st.payments, usdc: st.usdc, buyers: st.buyers, repeat_buyers: st.repeat_buyers };
}

// ─── Niches (same buckets as the research scan) ──────────────────────────────
const NICHES: [string, RegExp][] = [
  ["ai_models", /\bllm|gpt|claude|gemini|openai|anthropic|chat completion|inference|ai model|text generation|embedding/],
  ["image_video_audio", /image gen|generate (an )?image|text.to.(image|video|speech)|\btts\b|speech.to.text|transcri|video|audio|voice/],
  ["web_search_scrape", /web search|search the web|serp|google search|scrape|crawl|extract (text|content)|markdown|fetch (a )?url|screenshot/],
  ["people_company_data", /enrich|people|person|company|linkedin|lead|email (lookup|finder|verif)|contact|kyb|business data/],
  ["finance_stocks", /stock|equit|sec filing|edgar|earnings|forex|fx rate|\betf\b|options chain|fundamentals/],
  ["crypto", /crypto|token|defi|wallet|onchain|on-chain|blockchain|\bdex\b|swap|nft|solana|ethereum|bitcoin/],
  ["weather_geo", /weather|forecast|geocod|\bmaps?\b|location|ip (lookup|geo)|timezone/],
  ["security_trust", /security|vulnerab|\bcve\b|malware|phishing|threat|trust|reputation|sanction|compliance|\bkyc\b|\baml\b/],
  ["documents_files", /\bpdf\b|\bocr\b|document|convert|qr code|barcode|render/],
];
const nicheOf = (s: Seller) => { const t = s.text.toLowerCase(); return NICHES.find(([, rx]) => rx.test(t))?.[0] ?? "other"; };

function card(pay: string, s: Seller, best?: RouteSample) {
  const st = BOARD?.stats.get(pay);
  const r = best ?? s.samples[0];
  return {
    host: [...s.hosts][0] ?? null,
    endpoint: r?.url ?? null,
    price_usd: r?.price ?? null,
    description: r?.desc || null,
    pay_to: pay,
    listed_in: [...s.sources],
    routes: s.routes,
    evidence: evidence(st),
    ours: pay === OURS,
  };
}

// ─── /x402/recommend ─────────────────────────────────────────────────────────
const STOP = new Set(["the", "and", "for", "with", "that", "this", "from", "api", "data", "get", "find", "need", "want", "agent", "service", "endpoint", "x402", "call", "calls", "pay", "paid", "using", "use", "into", "what", "which", "best", "any", "some", "about"]);
const tokens = (q: string) => [...new Set(q.toLowerCase().match(/[a-z0-9][a-z0-9.-]{2,}/g) ?? [])].filter((t) => !STOP.has(t)).slice(0, 12);

export function recommend(q: string, limit = 5) {
  const idx = getIndex();
  if (!idx) return null;
  const toks = tokens(q);
  if (!toks.length) return null;
  // Rare words carry the meaning ("honeypot" vs "token"), so each term is weighted by inverse
  // document frequency across all sellers. A first version counted words equally and ranked a
  // loyalty-points API #2 for "token rug check honeypot" because it said "token" and "check".
  const texts = [...idx.sellers.entries()].map(([pay, s]) => [pay, s, s.text.toLowerCase()] as const);
  const N = texts.length;
  const idf = new Map(toks.map((t) => [t, Math.log((N + 1) / (1 + texts.filter(([, , x]) => x.includes(t)).length))]));
  const total = [...idf.values()].reduce((a, b) => a + b, 0) || 1;
  const scored: { pay: string; s: Seller; rel: number; relw: number; best: RouteSample; score: number }[] = [];
  for (const [pay, s, text] of texts) {
    const hit = toks.filter((t) => text.includes(t));
    if (!hit.length) continue;
    const relw = hit.reduce((a, t) => a + (idf.get(t) ?? 0), 0) / total; // 0..1
    let best = s.samples[0], bestW = -1;
    for (const r of s.samples) {
      const rt = (r.desc + " " + r.url).toLowerCase();
      const w = toks.filter((t) => rt.includes(t)).reduce((a, t) => a + (idf.get(t) ?? 0), 0);
      if (w > bestW) { best = r; bestW = w; }
    }
    scored.push({ pay, s, rel: hit.length, relw, best, score: relw * 30 + trust(BOARD?.stats.get(pay)) });
  }
  // Relevance first (a busy seller of the wrong thing is useless), then proven customers.
  const strong = scored.filter((x) => x.relw >= 0.6);
  const pool = strong.length >= Math.min(limit, 3) ? strong : scored;
  pool.sort((a, b) => b.score - a.score);
  const n = Math.min(Math.max(limit, 1), 10);
  const results = pool.slice(0, n).map((x, i) => ({ rank: i + 1, matched_terms: x.rel, relevance: Number(x.relw.toFixed(2)), ...card(x.pay, x.s, x.best) }));
  return {
    query: q,
    terms: toks,
    candidates: scored.length,
    results,
    ranking: "Relevance to your query first (rare words weigh more), then proven demand: repeat buyers (3+ payments from one wallet), distinct buyers and payments over the last 48h, measured on Base. Our own services are ranked by the same rules and flagged.",
    scoreboard: BOARD ? { measured_at: new Date(BOARD.at).toISOString(), sellers: BOARD.measured, window_hours: BOARD.window_hours } : { status: "measuring" },
    next: "Before paying a result, /x402/check?url=<endpoint> confirms it is live and pays the listed wallet.",
    as_of: new Date().toISOString(),
  };
}

/** Where we stand on the scoreboard: rank by repeat buyers among sellers with any payment. */
export function ourStanding() {
  if (!BOARD) return { status: "measuring" };
  const me = BOARD.stats.get(OURS);
  const ranked = [...BOARD.stats.entries()].filter(([, s]) => s.payments > 0 || s.giant)
    .sort((a, b) => (b[1].giant ? 1 : 0) - (a[1].giant ? 1 : 0) || b[1].repeat_buyers - a[1].repeat_buyers || b[1].buyers - a[1].buyers);
  const pos = ranked.findIndex(([w]) => w === OURS);
  return {
    status: "measured",
    measured_at: new Date(BOARD.at).toISOString(),
    window_hours: BOARD.window_hours,
    sellers_with_payments: ranked.length,
    rank: pos >= 0 ? pos + 1 : null,
    ours: me ?? null,
  };
}

// ─── /x402/leaderboard (free) ────────────────────────────────────────────────
let LB: { at: number; body: unknown } | null = null;
export function leaderboard() {
  const idx = getIndex();
  if (!idx || !BOARD) return { status: "warming_up", detail: !BOARD ? "no scoreboard measured yet" : "the seller directory index loads ~3 minutes after a restart; try again shortly", as_of: new Date().toISOString() };
  if (LB && LB.at === BOARD.at) return LB.body;
  const rows = [...idx.sellers.entries()].map(([pay, s]) => ({ pay, s, st: BOARD!.stats.get(pay) })).filter((r) => r.st && (r.st.repeat_buyers > 0 || r.st.giant || r.st.buyers >= 3));
  const byRepeat = (a: any, b: any) => (b.st.giant ? 1 : 0) - (a.st.giant ? 1 : 0) || b.st.repeat_buyers - a.st.repeat_buyers || b.st.buyers - a.st.buyers || b.st.usdc - a.st.usdc;
  const top = [...rows].sort(byRepeat).slice(0, 25).map((r, i) => ({ rank: i + 1, niche: nicheOf(r.s), ...card(r.pay, r.s) }));
  const niches: Record<string, unknown[]> = {};
  for (const r of [...rows].sort(byRepeat)) {
    const n = nicheOf(r.s);
    (niches[n] ??= []);
    if (niches[n].length < 5) niches[n].push(card(r.pay, r.s));
  }
  const totals = { sellers_indexed: idx.sellers.size, with_any_payment: [...BOARD.stats.values()].filter((s) => s.payments > 0 || s.giant).length, with_repeat_buyers: [...BOARD.stats.values()].filter((s) => s.repeat_buyers > 0).length };
  const body = {
    what_this_is: "x402 sellers on Base ranked by REPEAT buyers (wallets that paid 3+ times in 48h), the signal directory samplers cannot fake. Measured from USDC transfers on Base, every 12 hours.",
    window_hours: BOARD.window_hours,
    measured_at: new Date(BOARD.at).toISOString(),
    totals,
    top,
    by_niche: niches,
    paid_tools: { recommend: "/x402/recommend?q=<task>", check: "/x402/check?url=<endpoint>" },
  };
  LB = { at: BOARD.at, body };
  return body;
}

// ─── Routes ──────────────────────────────────────────────────────────────────
export const scoreboardRouter: Router = Router();
scoreboardRouter.get("/x402/recommend", (req: Request, res: Response) => {
  const q = String(req.query.q ?? "").slice(0, 200);
  const n = Number(req.query.limit ?? 5);
  return serve(res, "GET /x402/recommend", priceToUsd(PRICE_X402_RECOMMEND), q.slice(0, 40), async () => recommend(q, Number.isFinite(n) ? n : 5),
    "No x402 seller in the Bazaar or PayAI directories matches those words (or the index is still loading after a restart).");
});

const DESC =
  "Which x402 service should my agent use for this? Describe the task (e.g. 'transcribe audio', 'company enrichment', 'token rug check') and get the best matching x402 endpoints across Coinbase's Bazaar and PayAI, ranked by relevance and then by proven demand: repeat buyers, distinct buyers and payments over the last 48h, measured on Base. Each result has its price, endpoint and pay-to wallet.";
export const scoreboardRoutes = {
  "GET /x402/recommend": { accepts: [{ scheme: "exact", price: PRICE_X402_RECOMMEND, network: NETWORK, payTo: getReceiveAddress() }], description: DESC, mimeType: "application/json" },
};
export const scoreboardCatalog = [{ route: "GET /x402/recommend", price: PRICE_X402_RECOMMEND, params: "?q=transcribe+audio&limit=5", desc: DESC }];
export function validateRecommend(q: Record<string, any>): string | null {
  if (q.q === undefined) return null; // let crawlers see the 402
  const s = String(q.q).trim();
  if (s.length < 3 || s.length > 200) return "q must be 3 to 200 characters describing the task";
  if (q.limit !== undefined && !(Number.isInteger(Number(q.limit)) && Number(q.limit) >= 1 && Number(q.limit) <= 10)) return "limit must be 1 to 10";
  return null;
}
type In = Record<string, { type: string; required: boolean; default?: string; example?: string }>;
export const scoreboardDiscovery = {
  method: "GET" as const,
  path: "/x402/recommend",
  price: PRICE_X402_RECOMMEND,
  description: DESC,
  input: {
    q: { type: "string", required: true, example: "transcribe audio" },
    limit: { type: "integer", required: false, default: "5", example: "5" },
  } as In,
  output_example: {
    query: "transcribe audio",
    results: [{ rank: 1, host: "example.com", endpoint: "https://example.com/v1/transcribe", price_usd: 0.01, evidence: { status: "measured", window_hours: 48, payments: 412, buyers: 37, repeat_buyers: 11 }, ours: false }],
  },
};
