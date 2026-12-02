/**
 * trending.ts: the most-traded tokens on Base right now, counted from the swaps themselves.
 *
 * Why: /onchain/trending came from GeckoTerminal, whose API terms (CoinGecko's) forbid
 * redistribution. Trading activity is public chain data, so it is measured here: every Swap event in
 * the last ~10 minutes on Uniswap V2/V3 and Aerodrome, grouped by pool, ranked by swap count,
 * ignoring pools where both sides are majors (WETH/USDC and friends). The top pools are then priced
 * and sized by dexchain.ts.
 *
 * Nodes: V2/V3/Aerodrome swaps need a topic-only log query (no contract address), which the main
 * public Base node refuses; Tenderly's public gateway serves 1,000-block ranges and mainnet.base.org
 * 200-block ranges. V4 lives in one PoolManager contract and is read from the main node.
 */
import { decodeEventLog, encodeFunctionData, keccak256, parseAbi, parseAbiItem, type Address } from "viem";
import { onchainMarket, quotePriceUsd } from "./dexchain.js";
import { searchTokens } from "./tokenindex.js";

const MIN_LIQUIDITY = 10_000;
const WETH = "0x4200000000000000000000000000000000000006", USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

const TOPIC_RPCS: [string, number][] = [["https://base.gateway.tenderly.co", 1000], ["https://mainnet.base.org", 200]];
const MAIN_RPC = "https://base-rpc.publicnode.com";
const POOL_MANAGER = "0x498581ff718922c3f8e6a244956af099b2652b2b";
const T = {
  v3: "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67",
  v2: "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822",
  aero: "0xb3e2773606abfd36b5bd91394b3a54d1398336c65005baf7bf7a05efeffaf75b",
  v4: "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f",
};
const INIT_TOPIC = keccak256(new TextEncoder().encode("Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)"));
const MAJORS = new Set([
  "0x4200000000000000000000000000000000000006", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca",
  "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", "0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22", "0xc1cba3fcea344f92d9239c08c0568f6f2f0ee452",
  "0x50c5725949a6f0c72e6c4a641f24049a917db0cb", "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2", "0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42",
  "0x0000000000000000000000000000000000000000", "0x820c137fa70c8691f0e44dc420a5e53c168921dc", "0x04c0599ae5a44757c0af6f9ec3b93da8976c150a",
]);
const pairAbi = parseAbi(["function token0() view returns (address)", "function token1() view returns (address)"]);
const V4_SWAP = parseAbiItem("event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)");

async function rpc(url: string, method: string, params: unknown[]): Promise<any> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
  const j: any = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

/** Topic-only logs over [from, to], on the first node that serves them. */
async function topicLogs(topic: string, from: number, to: number): Promise<any[]> {
  for (const [url, max] of TOPIC_RPCS) {
    try {
      const out: any[] = [];
      const starts: number[] = [];
      for (let b = from; b <= to; b += max) starts.push(b);
      for (let i = 0; i < starts.length; i += 5) {
        const got = await Promise.all(starts.slice(i, i + 5).map((b) => rpc(url, "eth_getLogs", [{ topics: [topic], fromBlock: "0x" + b.toString(16), toBlock: "0x" + Math.min(to, b + max - 1).toString(16) }])));
        for (const g of got) out.push(...g);
      }
      return out;
    } catch { /* next node */ }
  }
  return [];
}

const tokenCache = new Map<string, [string, string] | null>();
async function poolTokens(pool: string): Promise<[string, string] | null> {
  if (tokenCache.has(pool)) return tokenCache.get(pool)!;
  try {
    const [a, b] = await Promise.all(["token0", "token1"].map((fn) => rpc(MAIN_RPC, "eth_call", [{ to: pool, data: encodeFunctionData({ abi: pairAbi, functionName: fn as "token0" }) }, "latest"])));
    const v: [string, string] = ["0x" + String(a).slice(-40), "0x" + String(b).slice(-40)];
    tokenCache.set(pool, v);
    return v;
  } catch { tokenCache.set(pool, null); return null; }
}

const v4KeyCache = new Map<string, [string, string] | null>();
/** currency0/currency1 of a V4 pool id, from its Initialize event (searched back up to ~3 days). */
async function v4Tokens(id: string, head: number): Promise<[string, string] | null> {
  if (v4KeyCache.has(id)) return v4KeyCache.get(id)!;
  for (let to = head; to > head - 1_300_000; to -= 50_000) {
    const logs = await rpc(MAIN_RPC, "eth_getLogs", [{ address: POOL_MANAGER, topics: [INIT_TOPIC, id], fromBlock: "0x" + Math.max(0, to - 49_999).toString(16), toBlock: "0x" + to.toString(16) }]).catch(() => []);
    if (logs.length) { const v: [string, string] = ["0x" + logs[0].topics[2].slice(26), "0x" + logs[0].topics[3].slice(26)]; v4KeyCache.set(id, v); return v; }
  }
  v4KeyCache.set(id, null);
  return null;
}

/** Most-traded non-major tokens on Base over the last `minutes` minutes. */
export async function trendingBase(minutes = 10, max = 12) {
  const scan = max * 3; // pick extra candidates: the liquidity filter drops many
  const head = parseInt(await rpc(MAIN_RPC, "eth_blockNumber", []), 16) - 3;
  const from = head - Math.round((minutes * 60) / 0.2);
  // Uniswap V4 is left out until dexchain.ts can price V4 pools: its tokens were always dropped
  // after slow pool-key lookups.
  const [v3, v2, aero] = await Promise.all([topicLogs(T.v3, from, head), topicLogs(T.v2, from, head), topicLogs(T.aero, from, head)]);
  type P = { key: string; kind: string; swaps: number; txs: Set<string>; logs: any[] };
  const pools = new Map<string, P>();
  const add = (key: string, kind: string, l: any) => {
    let p = pools.get(key); if (!p) { p = { key, kind, swaps: 0, txs: new Set(), logs: [] }; pools.set(key, p); }
    p.swaps++; p.txs.add(l.transactionHash); if (p.logs.length < 400) p.logs.push(l);
  };
  for (const l of v3) add(l.address.toLowerCase(), "v3", l);
  for (const l of v2) add(l.address.toLowerCase(), "v2", l);
  for (const l of aero) add(l.address.toLowerCase(), "aerodrome", l);

  const ranked = [...pools.values()].sort((a, b) => b.txs.size - a.txs.size);
  const picked: { p: P; token: string; quote: string }[] = [];
  for (const p of ranked) {
    if (picked.length >= scan) break;
    const toks = await poolTokens(p.key);
    if (!toks) continue;
    const [a, b] = toks.map((x) => x.toLowerCase());
    const token = !MAJORS.has(a) ? a : !MAJORS.has(b) ? b : null;
    if (!token) continue; // WETH/USDC and similar: busy but not "trending"
    if (picked.some((x) => x.token === token)) continue;
    const quote = token === a ? b : a;
    // Cheap pre-check before a full market read: the pool's quote-side balance (WETH/USDC only).
    const qPrice = quote === WETH ? await quotePriceUsd("base", WETH) : quote === USDC ? 1 : null;
    if (qPrice != null) {
      const bal = await rpc(MAIN_RPC, "eth_call", [{ to: quote, data: "0x70a08231" + p.key.slice(2).padStart(64, "0") }, "latest"]).catch(() => null);
      const usd = bal ? (Number(BigInt(bal)) / 10 ** (quote === USDC ? 6 : 18)) * qPrice : null;
      if (usd != null && usd < MIN_LIQUIDITY / 2) continue;
    }
    picked.push({ p, token, quote });
  }
  // Priced three at a time: twelve market reads at once get throttled by the public node, pool reads
  // fail, and the survivors give a wrong (far too small) liquidity figure.
  const limit3 = async <T, R>(xs: T[], f: (x: T) => Promise<R>): Promise<R[]> => { const out: R[] = []; for (let i = 0; i < xs.length; i += 3) out.push(...(await Promise.all(xs.slice(i, i + 3).map(f)))); return out; };
  const rows = (await limit3(picked, async ({ p, token, quote }) => {
    const m: any = await onchainMarket(token, "base", { activity: false, age: false }).catch(() => null);
    if (!m) return null; // traded on a DEX we do not price (another V3 fork): leave it out rather than show blanks
    // Thin pools with hundreds of trades are bots churning volume (seen: 308 trades against $1 of
    // liquidity), not demand: below MIN_LIQUIDITY a pool is not "trending".
    if ((m.liquidity_usd ?? 0) < MIN_LIQUIDITY) return null;
    const sym = String(m.token?.symbol ?? "");
    const twin = sym ? (await searchTokens(sym, "base", 5)).find((e) => e.symbol.toLowerCase() === sym.toLowerCase() && e.address !== token && e.src === "list") : null;
    return {
      name: `${m?.token?.symbol ?? token.slice(0, 8)} / ${quote === "0x0000000000000000000000000000000000000000" ? "ETH" : m?.quote ?? quote.slice(0, 8)}`,
      token_address: token, token_symbol: m?.token?.symbol ?? null, token_name: m?.token?.name ?? null,
      pool: { dex: p.kind === "aerodrome" ? "aerodrome" : `uniswap_${p.kind}`, pool_address: p.key },
      swaps_last_window: p.swaps, transactions_last_window: p.txs.size,
      price_usd: m?.price_usd ?? null, liquidity_usd: m?.liquidity_usd ?? null, fdv: m?.fdv ?? null,
      ...(twin ? { warning: `uses the symbol ${sym} of a listed token at ${twin.address}: possible impersonation` } : {}),
    };
  })).filter(Boolean);
  const out = rows.slice(0, max);
  return { chain: "base", window_minutes: minutes, min_liquidity_usd: MIN_LIQUIDITY, count: out.length, pools: out, source: "onchain (swap events on Uniswap V2/V3 and Aerodrome, counted by us)", as_of: new Date().toISOString() };
}

/** Served from a store refreshed every 3 minutes in the background, so a paid call never waits. */
let store: { at: number; v: any } | null = null;
let inflight: Promise<any> | null = null;
function refresh(): Promise<any> {
  if (!inflight) inflight = trendingBase().then((v) => { if (v.count) store = { at: Date.now(), v }; return v; }).finally(() => { inflight = null; });
  return inflight;
}
export async function trendingBaseCached(): Promise<any> {
  if (store && Date.now() - store.at < 15 * 60_000) return store.v;
  return refresh();
}
if (process.env.NODE_ENV !== "test") {
  setTimeout(() => void refresh().catch(() => {}), 45_000).unref?.();
  setInterval(() => void refresh().catch(() => {}), 3 * 60_000).unref?.();
}
