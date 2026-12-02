/**
 * dexchain.ts: token market data read straight from DEX contracts, on five EVM chains.
 *
 * Why: DexScreener's API terms forbid making its data "or any portion thereof" available to third
 * parties, CoinGecko/GeckoTerminal forbid resale, and every aggregator checked on 2026-12-02 either
 * forbade it or said nothing. Chain state is public. So the market numbers we sell (price, pool
 * liquidity, 24h volume, buys/sells, 24h price change, pool age) are computed here from the pools
 * themselves, over public RPC nodes, and DexScreener is only a fallback for what this cannot see.
 *
 * Coverage: Uniswap V2/V3 everywhere they are deployed, plus Aerodrome and Aerodrome Slipstream (Base), SushiSwap (Ethereum,
 * Arbitrum, Polygon), Camelot (Arbitrum), Velodrome and Velodrome Slipstream (Optimism) and QuickSwap (Polygon), against each
 * chain's wrapped native coin and its main dollar stablecoins. Quote assets are priced on-chain from
 * their own deepest stablecoin pool, so nothing here depends on an exchange's price feed.
 * Not covered: Uniswap V4 (singleton PoolManager) and other concentrated-liquidity forks.
 * Pool age needs archive state, which only the free Base node serves; elsewhere it is null.
 */
import { createPublicClient, fallback, http, parseAbi, parseAbiItem, type Address, type PublicClient } from "viem";
import { arbitrum, base, mainnet, optimism, polygon } from "viem/chains";
import { recordToken } from "./tokenindex.js";

type Factory = { kind: "v2" | "v3" | "solidly" | "cl"; address: Address; dex: string };
type ChainCfg = {
  key: string; chain: any; rpcs: string[]; logRpc: string; blockSec: number; logRange: number; archive: boolean;
  native: Address; nativeSymbol: string; stables: Address[]; quotes: Address[]; factories: Factory[];
};

const UNI_V3_DEFAULT: Address = "0x1F98431c8aD98523631AE4a59f267346ea31F984";
const CHAINS: Record<string, ChainCfg> = {
  base: {
    key: "base", chain: base, rpcs: ["https://base-rpc.publicnode.com", "https://mainnet.base.org"], logRpc: "https://base-rpc.publicnode.com", blockSec: 0.2, logRange: 50_000, archive: true,
    native: "0x4200000000000000000000000000000000000006", nativeSymbol: "WETH",
    stables: ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"],
    quotes: ["0x4200000000000000000000000000000000000006", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"],
    factories: [
      { kind: "v2", address: "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6", dex: "uniswap_v2" },
      { kind: "v3", address: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD", dex: "uniswap_v3" },
      { kind: "solidly", address: "0x420DD381b31aEf6683db6B902084cB0FFECe40Da", dex: "aerodrome" },
      { kind: "cl", address: "0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A", dex: "aerodrome_slipstream" },
    ],
  },
  ethereum: {
    key: "ethereum", chain: mainnet, rpcs: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"], logRpc: "https://ethereum-rpc.publicnode.com", blockSec: 12, logRange: 4_000, archive: false,
    native: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", nativeSymbol: "WETH",
    stables: ["0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "0xdAC17F958D2ee523a2206206994597C13D831ec7"],
    quotes: ["0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "0xdAC17F958D2ee523a2206206994597C13D831ec7"],
    factories: [
      { kind: "v2", address: "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f", dex: "uniswap_v2" },
      { kind: "v3", address: UNI_V3_DEFAULT, dex: "uniswap_v3" },
      { kind: "v2", address: "0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac", dex: "sushiswap" },
    ],
  },
  arbitrum: {
    key: "arbitrum", chain: arbitrum, rpcs: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"], logRpc: "https://arb1.arbitrum.io/rpc", blockSec: 0.29, logRange: 40_000, archive: false,
    native: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", nativeSymbol: "WETH",
    stables: ["0xaf88d065e77c8cC2239327C5EDb3A432268e5831", "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8", "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9"],
    quotes: ["0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8", "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9"],
    factories: [
      { kind: "v3", address: UNI_V3_DEFAULT, dex: "uniswap_v3" },
      { kind: "v2", address: "0xc35DADB65012eC5796536bD9864eD8773aBc74C4", dex: "sushiswap" },
      { kind: "v2", address: "0x6EcCab422D763aC031210895C81787E87B43A652", dex: "camelot" },
    ],
  },
  optimism: {
    key: "optimism", chain: optimism, rpcs: ["https://mainnet.optimism.io", "https://optimism-rpc.publicnode.com"], logRpc: "https://mainnet.optimism.io", blockSec: 2, logRange: 9_000, archive: false,
    native: "0x4200000000000000000000000000000000000006", nativeSymbol: "WETH",
    stables: ["0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58"],
    quotes: ["0x4200000000000000000000000000000000000006", "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58"],
    factories: [
      { kind: "v3", address: UNI_V3_DEFAULT, dex: "uniswap_v3" },
      { kind: "solidly", address: "0xF1046053aa5682b4F9a81b5481394DA16BE5FF5a", dex: "velodrome" },
      { kind: "cl", address: "0xCc0bDDB707055e04e497aB22a59c2aF4391cd12F", dex: "velodrome_slipstream" },
    ],
  },
  polygon: {
    key: "polygon", chain: polygon, rpcs: ["https://polygon-bor-rpc.publicnode.com", "https://polygon.drpc.org"], logRpc: "https://polygon-bor-rpc.publicnode.com", blockSec: 1.5, logRange: 9_000, archive: false,
    native: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270", nativeSymbol: "WPOL",
    stables: ["0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174", "0xc2132D05D31c914a87C6611C10748AEb04B58e8F"],
    quotes: ["0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270", "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619", "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174", "0xc2132D05D31c914a87C6611C10748AEb04B58e8F"],
    factories: [
      { kind: "v3", address: UNI_V3_DEFAULT, dex: "uniswap_v3" },
      { kind: "v2", address: "0x5757371414417b8C6CAad45bAeF941aBc7d3Ab32", dex: "quickswap" },
      { kind: "v2", address: "0xc35DADB65012eC5796536bD9864eD8773aBc74C4", dex: "sushiswap" },
    ],
  },
};
export const DEX_CHAINS = Object.keys(CHAINS);
/** Current gas price on a chain, in wei (read from its public node). */
export async function gasPriceWei(chainKey: string): Promise<bigint | null> {
  const cfg = CHAINS[chainKey]; if (!cfg) return null;
  return client(cfg).getGasPrice().catch(() => null);
}
/** USD price of a quote asset (WETH, WPOL, stables) on a chain, read on-chain. */
export async function quotePriceUsd(chainKey: string, asset: string): Promise<number | null> {
  const cfg = CHAINS[chainKey]; return cfg ? quoteUsd(cfg, asset as Address).catch(() => null) : null;
}
/** Wrapped native coin and RPC endpoints for a chain (used by the honeypot simulator). */
export function chainMeta(key: string): { native: Address; nativeSymbol: string; rpcs: string[] } | null {
  const c = CHAINS[key]; return c ? { native: c.native, nativeSymbol: c.nativeSymbol, rpcs: c.rpcs } : null;
}
const ALIASES: Record<string, string> = { eth: "ethereum", mainnet: "ethereum", "1": "ethereum", "8453": "base", "42161": "arbitrum", arb: "arbitrum", "10": "optimism", op: "optimism", "137": "polygon", matic: "polygon" };
export const dexChainKey = (c?: string) => { const k = String(c ?? "base").toLowerCase(); return CHAINS[k] ? k : ALIASES[k] ?? null; };

// Log queries go to one node per chain that serves wide eth_getLogs ranges; a fallback node with a
// 100-block cap (drpc's free plan) turned every 24h volume read on Ethereum into a failure.
const logClients = new Map<string, PublicClient>();
function logClient(cfg: ChainCfg): PublicClient {
  let c = logClients.get(cfg.key);
  if (!c) { c = createPublicClient({ chain: cfg.chain, transport: http(cfg.logRpc, { timeout: 15_000, retryCount: 1 }) }) as unknown as PublicClient; logClients.set(cfg.key, c); }
  return c;
}
const clients = new Map<string, PublicClient>();
function client(cfg: ChainCfg): PublicClient {
  let c = clients.get(cfg.key);
  if (!c) {
    c = createPublicClient({ chain: cfg.chain, transport: fallback(cfg.rpcs.map((u) => http(u, { timeout: 10_000 }))), batch: { multicall: true } }) as unknown as PublicClient;
    clients.set(cfg.key, c);
  }
  return c;
}

const ZERO = "0x0000000000000000000000000000000000000000";
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)", "function symbol() view returns (string)", "function name() view returns (string)", "function totalSupply() view returns (uint256)"]);
const v2F = parseAbi(["function getPair(address,address) view returns (address)"]);
const v3F = parseAbi(["function getPool(address,address,uint24) view returns (address)"]);
const solF = parseAbi(["function getPool(address,address,bool) view returns (address)"]);
const clF = parseAbi(["function getPool(address,address,int24) view returns (address)"]);
const clP = parseAbi(["function slot0() view returns (uint160 sqrtPriceX96, int24, uint16, uint16, uint16, bool)"]);
const CL_SPACINGS = [1, 50, 100, 200, 2000];
const v3P = parseAbi(["function slot0() view returns (uint160 sqrtPriceX96, int24, uint16, uint16, uint16, uint8, bool)", "function token0() view returns (address)"]);
const t0 = parseAbi(["function token0() view returns (address)"]);
const SWAP_V2 = parseAbiItem("event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)");
const SWAP_V3 = parseAbiItem("event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)");
const SWAP_SOL = parseAbiItem("event Swap(address indexed sender, address indexed to, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out)");
const V3_FEES = [100, 500, 3000, 10000];

type Pool = { address: Address; dex: string; quote: Address; kind: "v2" | "v3" | "solidly" | "cl" };
const lc = (a: string) => a.toLowerCase();

async function findPools(cfg: ChainCfg, token: Address): Promise<Pool[]> {
  const c = client(cfg);
  const calls: { p: Promise<Address>; pool: Omit<Pool, "address"> }[] = [];
  for (const quote of cfg.quotes) {
    if (lc(quote) === lc(token)) continue;
    for (const f of cfg.factories) {
      if (f.kind === "v2") calls.push({ p: c.readContract({ address: f.address, abi: v2F, functionName: "getPair", args: [token, quote] }), pool: { dex: f.dex, quote, kind: "v2" } });
      else if (f.kind === "v3") for (const fee of V3_FEES) calls.push({ p: c.readContract({ address: f.address, abi: v3F, functionName: "getPool", args: [token, quote, fee] }), pool: { dex: `${f.dex}_${fee / 10000}%`, quote, kind: "v3" } });
      else if (f.kind === "cl") for (const ts of CL_SPACINGS) calls.push({ p: c.readContract({ address: f.address, abi: clF, functionName: "getPool", args: [token, quote, ts] }), pool: { dex: `${f.dex}_${ts}`, quote, kind: "cl" } });
      else for (const stable of [false, true]) calls.push({ p: c.readContract({ address: f.address, abi: solF, functionName: "getPool", args: [token, quote, stable] }), pool: { dex: stable ? `${f.dex}_stable` : f.dex, quote, kind: "solidly" } });
    }
  }
  const res = await Promise.allSettled(calls.map((x) => x.p));
  return res.flatMap((r, i) => (r.status === "fulfilled" && r.value && r.value !== ZERO ? [{ address: r.value, ...calls[i].pool }] : []));
}

const decCache = new Map<string, number>();
async function decimalsOf(cfg: ChainCfg, a: Address): Promise<number> {
  const k = `${cfg.key}:${lc(a)}`;
  if (!decCache.has(k)) decCache.set(k, Number(await client(cfg).readContract({ address: a, abi: erc20, functionName: "decimals" })));
  return decCache.get(k)!;
}

type Read = Pool & { quoteBal: number; tokenBal: number; priceInQuote: number | null; token0: Address };
async function readPool(cfg: ChainCfg, token: Address, tDec: number, p: Pool): Promise<Read> {
  const c = client(cfg);
  const qDec = await decimalsOf(cfg, p.quote);
  const [qBal, tBal, token0] = await Promise.all([
    c.readContract({ address: p.quote, abi: erc20, functionName: "balanceOf", args: [p.address] }),
    c.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [p.address] }),
    c.readContract({ address: p.address, abi: t0, functionName: "token0" }),
  ]);
  const q = Number(qBal) / 10 ** qDec, t = Number(tBal) / 10 ** tDec;
  let priceInQuote: number | null = null;
  if (p.kind === "v3" || p.kind === "cl") {
    const slot0 = p.kind === "cl"
      ? await c.readContract({ address: p.address, abi: clP, functionName: "slot0" })
      : await c.readContract({ address: p.address, abi: v3P, functionName: "slot0" });
    const ratio = (Number(slot0[0]) / 2 ** 96) ** 2; // token1 per token0, raw units
    priceInQuote = (lc(token0) === lc(token) ? ratio : 1 / ratio) * 10 ** (tDec - qDec);
  } else if (t > 0) priceInQuote = q / t;
  return { ...p, quoteBal: q, tokenBal: t, priceInQuote, token0 };
}

/** USD price of each quote asset, read from that asset's deepest stablecoin pool on the same chain. */
const quoteUsdCache = new Map<string, { at: number; v: number }>();
const quoteUsdInflight = new Map<string, Promise<number | null>>();
/**
 * Concurrent callers share one read, and if a fresh read fails the last good price (up to an hour
 * old) is used: when this returned null, every pool quoted in that asset was silently dropped, so a
 * token's WETH pools vanished and its liquidity read as a few thousand dollars instead of millions.
 */
async function quoteUsd(cfg: ChainCfg, quote: Address): Promise<number | null> {
  if (cfg.stables.some((s) => lc(s) === lc(quote))) return 1;
  const k = `${cfg.key}:${lc(quote)}`;
  const hit = quoteUsdCache.get(k);
  if (hit && Date.now() - hit.at < 60_000) return hit.v;
  let p = quoteUsdInflight.get(k);
  if (!p) {
    p = (async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const dec = await decimalsOf(cfg, quote);
          const stableCfg = { ...cfg, quotes: cfg.stables };
          const pools = await findPools(stableCfg, quote);
          const reads = (await Promise.allSettled(pools.map((pl) => readPool(stableCfg, quote, dec, pl)))).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
          const best = reads.filter((r) => r.priceInQuote && r.quoteBal > 10_000).sort((a, b) => b.quoteBal - a.quoteBal)[0];
          if (best?.priceInQuote) { quoteUsdCache.set(k, { at: Date.now(), v: best.priceInQuote }); return best.priceInQuote; }
        } catch { /* retry once */ }
      }
      return hit && Date.now() - hit.at < 3600_000 ? hit.v : null;
    })().finally(() => quoteUsdInflight.delete(k));
    quoteUsdInflight.set(k, p);
  }
  return p;
}

/**
 * Seconds per block, measured from the chain (cached for an hour). Block times change: Base went
 * from 2 s to 0.2 s, and a hard-coded 2 s made a "24h" window on Base cover 2.4 hours.
 */
const blockTimeCache = new Map<string, { at: number; v: number }>();
async function blockSeconds(cfg: ChainCfg): Promise<number> {
  const hit = blockTimeCache.get(cfg.key);
  if (hit && Date.now() - hit.at < 3600_000) return hit.v;
  try {
    const c = logClient(cfg), head = await c.getBlockNumber();
    const [a, b] = await Promise.all([c.getBlock({ blockNumber: head }), c.getBlock({ blockNumber: head - 2000n })]);
    const v = Number(a.timestamp - b.timestamp) / 2000;
    if (v > 0.05 && v < 30) { blockTimeCache.set(cfg.key, { at: Date.now(), v }); return v; }
  } catch { /* fall back to the configured value */ }
  return cfg.blockSec;
}

/**
 * 24h swaps across a token's pools: USD volume, buy/sell counts, and the price at the first swap in
 * the deepest pool. One log query per swap-event shape (address lists), not one per pool, because
 * a token's trading is often in small concentrated pools rather than its deepest one.
 */
async function swapStats(cfg: ChainCfg, pools: (Read & { qUsd: number })[], token: Address, tDec: number, usdOf: (q: Address) => number) {
  const c = logClient(cfg);
  const head = Number(await c.getBlockNumber()) - 3; // a few blocks behind the tip: nodes lag each other
  const span = Math.ceil(86_400 / (await blockSeconds(cfg)));
  let calls = 0;
  async function logsFor(addresses: Address[], event: any): Promise<any[]> {
    const out: any[] = [];
    async function range(from: number, to: number): Promise<void> {
      if (++calls > 120) throw new Error("too many log requests");
      try { out.push(...(await c.getLogs({ address: addresses, event, fromBlock: BigInt(from), toBlock: BigInt(to) }))); }
      catch (e) { if (to - from < 200) throw e; const mid = Math.floor((from + to) / 2); await range(from, mid); await range(mid + 1, to); }
    }
    const starts: number[] = [];
    for (let from = head - span; from <= head; from += cfg.logRange) starts.push(from);
    for (let i = 0; i < starts.length; i += 6) await Promise.all(starts.slice(i, i + 6).map((f) => range(f, Math.min(head, f + cfg.logRange - 1))));
    return out;
  }
  const groups: [any, typeof pools][] = [
    [SWAP_V3, pools.filter((p) => p.kind === "v3" || p.kind === "cl")],
    [SWAP_V2, pools.filter((p) => p.kind === "v2")],
    [SWAP_SOL, pools.filter((p) => p.kind === "solidly")],
  ];
  const byAddr = new Map(pools.map((p) => [lc(p.address), p]));
  const qDec = new Map<string, number>();
  for (const p of pools) qDec.set(lc(p.quote), await decimalsOf(cfg, p.quote));
  let volUsd = 0, buys = 0, sells = 0, firstPrice: number | null = null;
  const deepest = lc(pools[0].address);
  // Public nodes accept at most 10 addresses per eth_getLogs, so each pool list goes in batches.
  const batched = (ps: typeof pools, event: any) => {
    const out: Promise<any[]>[] = [];
    for (let i = 0; i < ps.length; i += 10) out.push(logsFor(ps.slice(i, i + 10).map((p) => p.address), event));
    return Promise.all(out).then((xs) => xs.flat());
  };
  const fetched = await Promise.all(groups.map(([event, ps]) => (ps.length ? batched(ps, event) : Promise.resolve([]))));
  for (let g = 0; g < groups.length; g++) {
    const event = groups[g][0];
    for (const l of fetched[g]) {
      const pool = byAddr.get(lc(l.address)); if (!pool) continue;
      const a = l.args, tokenIs0 = lc(pool.token0) === lc(token), qd = qDec.get(lc(pool.quote))!;
      let tokenDelta: number, quoteDelta: number; // positive = into the pool
      if (event === SWAP_V3) {
        const a0 = Number(a.amount0), a1 = Number(a.amount1);
        tokenDelta = (tokenIs0 ? a0 : a1) / 10 ** tDec; quoteDelta = (tokenIs0 ? a1 : a0) / 10 ** qd;
        if (firstPrice == null && lc(l.address) === deepest) { const r = (Number(a.sqrtPriceX96) / 2 ** 96) ** 2; firstPrice = (tokenIs0 ? r : 1 / r) * 10 ** (tDec - qd); }
      } else {
        const in0 = Number(a.amount0In), in1 = Number(a.amount1In), out0 = Number(a.amount0Out), out1 = Number(a.amount1Out);
        tokenDelta = (tokenIs0 ? in0 - out0 : in1 - out1) / 10 ** tDec; quoteDelta = (tokenIs0 ? in1 - out1 : in0 - out0) / 10 ** qd;
        if (firstPrice == null && lc(l.address) === deepest && tokenDelta !== 0) firstPrice = Math.abs(quoteDelta / tokenDelta);
      }
      volUsd += Math.abs(quoteDelta) * usdOf(pool.quote);
      if (tokenDelta < 0) buys++; else if (tokenDelta > 0) sells++; // token leaving the pool = a buy
    }
  }
  return { volumeUsd: volUsd, buys, sells, firstPriceInQuote: firstPrice };
}

/** Block in which a contract was deployed (binary search over historical code). Archive nodes only. */
const ageCache = new Map<string, number | null>();
async function createdAt(cfg: ChainCfg, addr: Address): Promise<number | null> {
  if (!cfg.archive) return null;
  const k = `${cfg.key}:${lc(addr)}`;
  if (ageCache.has(k)) return ageCache.get(k)!;
  const c = client(cfg);
  try {
    let lo = 0n, hi = await c.getBlockNumber();
    for (let i = 0; i < 40 && lo < hi; i++) {
      const mid = (lo + hi) / 2n;
      const code = await c.getCode({ address: addr, blockNumber: mid });
      if (code && code !== "0x") hi = mid; else lo = mid + 1n;
    }
    const ts = Number((await c.getBlock({ blockNumber: hi })).timestamp) * 1000;
    ageCache.set(k, ts);
    return ts;
  } catch { return null; }
}

export type OnchainMarket = Awaited<ReturnType<typeof onchainMarket>>;

/** Price, liquidity, 24h activity and pool age for a token, from its pools on one chain. */
export async function onchainMarket(address: string, chainKey = "base", opts: { activity?: boolean; age?: boolean } = {}) {
  const key = dexChainKey(chainKey);
  if (!key) return null;
  const cfg = CHAINS[key];
  const token = address as Address;
  const c = client(cfg);
  const [pools, decimals, symbol, name, supply] = await Promise.all([
    findPools(cfg, token),
    c.readContract({ address: token, abi: erc20, functionName: "decimals" }).then(Number),
    c.readContract({ address: token, abi: erc20, functionName: "symbol" }).catch(() => null),
    c.readContract({ address: token, abi: erc20, functionName: "name" }).catch(() => null),
    c.readContract({ address: token, abi: erc20, functionName: "totalSupply" }).catch(() => null),
  ]);
  if (!pools.length) {
    // No V2/V3/Solidly pool: on Base, new launches usually trade only in a Uniswap V4 pool.
    if (key !== "base") return null;
    const v4 = await import("./v4market.js").then((m) => m.v4Market(address, { activity: opts.activity })).catch(() => null);
    if (v4) recordToken(key, address, v4.token.symbol, v4.token.name);
    return v4 as any;
  }
  recordToken(key, address, symbol, name); // grows the /dex-search index (tokenindex.ts)
  const reads = (await Promise.allSettled(pools.map((p) => readPool(cfg, token, decimals, p)))).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  const usd = new Map<string, number | null>();
  for (const q of new Set(reads.map((r) => lc(r.quote)))) usd.set(q, await quoteUsd(cfg, q as Address).catch(() => null));
  const valued = reads.filter((r) => usd.get(lc(r.quote))).map((r) => ({ ...r, qUsd: r.quoteBal * usd.get(lc(r.quote))!, priceUsd: r.priceInQuote != null ? r.priceInQuote * usd.get(lc(r.quote))! : null }));
  if (!valued.length) return null;
  // Price from the pool holding the most quote-side value: a dust pool can carry an absurd price.
  const ref = valued.reduce((a, b) => (b.qUsd > a.qUsd ? b : a));
  const price = ref.priceUsd != null && Number.isFinite(ref.priceUsd) && ref.priceUsd > 0 ? ref.priceUsd : null;
  const sized = valued.map((p) => ({ ...p, liq: p.qUsd + (price != null ? p.tokenBal * price : p.qUsd) })).sort((a, b) => b.liq - a.liq);
  const best = sized[0];
  const totalLiq = sized.reduce((s, p) => s + p.liq, 0);

  // 24h activity across the 20 deepest pools.
  const [act, born] = await Promise.all([
    opts.activity === false ? null : swapStats(cfg, sized.slice(0, 20), token, decimals, (q) => usd.get(lc(q)) ?? 0).catch((e) => { if (process.env.DEXCHAIN_DEBUG) console.error("swapStats", e); return null; }),
    opts.age === false ? null : createdAt(cfg, best.address),
  ]);
  const change24 = act?.firstPriceInQuote && best.priceInQuote ? ((best.priceInQuote - act.firstPriceInQuote) / act.firstPriceInQuote) * 100 : null;
  const fdv = price != null && supply != null ? (Number(supply) / 10 ** decimals) * price : null;
  return {
    query: address,
    chain: key,
    token: { symbol, name, address, decimals },
    quote: best.quote === cfg.native ? cfg.nativeSymbol : (await c.readContract({ address: best.quote, abi: erc20, functionName: "symbol" }).catch(() => "?")),
    price_usd: price != null ? Number(price.toPrecision(6)) : null,
    // Sanity: a mis-scaled pool (odd decimals, a dust pool with an absurd price) can read as
    // trillions of dollars; anything above $100B is reported as unknown rather than passed on.
    liquidity_usd: best.liq < 1e11 ? Math.round(best.liq) : null,
    liquidity_usd_all_pools: totalLiq < 1e11 ? Math.round(totalLiq) : null,
    volume_24h: act ? Math.round(act.volumeUsd) : null,
    price_change_pct: { m5: null, h1: null, h6: null, h24: change24 != null ? Number(change24.toFixed(2)) : null },
    fdv: fdv != null ? Math.round(fdv) : null,
    market_cap: null,
    txns_24h: act ? { buys: act.buys, sells: act.sells } : null,
    pair_created_at: born,
    dex: best.dex,
    pair_address: best.address,
    pools: sized.slice(0, 8).map((p) => ({ dex: p.dex, kind: p.kind, address: p.address, quote: p.quote, liquidity_usd: Math.round(p.liq), quote_reserve: p.quoteBal })),
    pairs_considered: sized.length,
    source: "onchain",
    as_of: new Date().toISOString(),
  };
}
