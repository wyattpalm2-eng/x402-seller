/**
 * New Base pools read straight from the DEX factories, used when GeckoTerminal is rate-limiting us.
 *
 * Why: /alpha/launches, /onchain/new and find_new_launches all came from GeckoTerminal's new_pools
 * feed, which 429s Render's shared IP for minutes at a time; those routes then answered 502 to
 * paying bots and to directory health probes. Pool creation is an on-chain event, so the same list
 * can be read from a public RPC: PairCreated (Uniswap V2), PoolCreated (Uniswap V3) and PoolCreated
 * (Aerodrome) over the last couple of hours, kept when one side is WETH or USDC, and sized from the
 * pool's own quote-token balance.
 *
 * Uniswap V4 (most new Base launches since late 2026) is read from the PoolManager's Initialize
 * events, for pools paired with native ETH, WETH or USDC. V4 keeps every pool's funds in one
 * singleton contract, so there is no per-pool balance to size it by: V4 entries carry
 * liquidity_usd null rather than a guess. Volume and FDV are not available from this source.
 */
import { createPublicClient, fallback, http, parseAbiItem, parseAbi, type Address, type Log } from "viem";
import { base } from "viem/chains";
import { cryptoPrice } from "./data.js";

const client = createPublicClient({
  chain: base,
  transport: fallback([http("https://base-rpc.publicnode.com", { timeout: 10_000 }), http("https://mainnet.base.org", { timeout: 10_000 })]),
  batch: { multicall: true },
});

const WETH = "0x4200000000000000000000000000000000000006";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const FACTORIES: { address: Address; dex: string; event: any; pool: (l: any) => Address }[] = [
  { address: "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6", dex: "uniswap_v2", event: parseAbiItem("event PairCreated(address indexed token0, address indexed token1, address pair, uint256)"), pool: (l) => l.args.pair },
  { address: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD", dex: "uniswap_v3", event: parseAbiItem("event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)"), pool: (l) => l.args.pool },
  { address: "0x420DD381b31aEf6683db6B902084cB0FFECe40Da", dex: "aerodrome", event: parseAbiItem("event PoolCreated(address indexed token0, address indexed token1, bool indexed stable, address pool, uint256)"), pool: (l) => l.args.pool },
];
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function symbol() view returns (string)", "function name() view returns (string)"]);
const BLOCK_SECONDS = 0.2;
const V4_POOL_MANAGER: Address = "0x498581fF718922c3f8e6A244956aF099B2652b2b";
const V4_INIT = parseAbiItem("event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)");
const NATIVE = "0x0000000000000000000000000000000000000000";

export type NewPool = { address: string; pool_address: string; name: string | null; symbol: string | null; dex: string; created_at: string; liquidity_usd: number | null; fdv_usd: null; volume_24h: null };

/** Base pools created in the last `hours`, newest first, quote side WETH or USDC. */
export async function newBasePools(hours = 2, max = 20): Promise<NewPool[]> {
  const head = await client.getBlockNumber();
  const from = head - BigInt(Math.round((hours * 3600) / BLOCK_SECONDS));
  const logs: { log: Log & { args: any }; dex: string; pool: Address }[] = [];
  for (const f of FACTORIES) {
    const STEP = 45_000n;
    for (let b = from; b <= head; b += STEP) {
      const to = b + STEP - 1n > head ? head : b + STEP - 1n;
      const got = await client.getLogs({ address: f.address, event: f.event, fromBlock: b, toBlock: to }).catch(() => []);
      for (const l of got as any[]) logs.push({ log: l, dex: f.dex, pool: f.pool(l) });
    }
  }
  // Uniswap V4: a shorter window (its event log is busy and slow to read on public RPCs).
  const v4From = head - BigInt(Math.round((Math.min(hours, 0.5) * 3600) / BLOCK_SECONDS));
  for (let b = v4From; b <= head; b += 3000n) {
    const to = b + 2999n > head ? head : b + 2999n;
    const got = await client.getLogs({ address: V4_POOL_MANAGER, event: V4_INIT, fromBlock: b, toBlock: to }).catch(() => []);
    for (const l of got as any[]) {
      const c0 = String(l.args.currency0).toLowerCase();
      logs.push({ log: { ...l, args: { token0: c0 === NATIVE ? WETH : c0, token1: l.args.currency1 } }, dex: "uniswap_v4", pool: l.args.id });
    }
  }
  const seen = new Set<string>();
  const cands = logs
    .map((x) => {
      const t0 = String(x.log.args.token0).toLowerCase(), t1 = String(x.log.args.token1).toLowerCase();
      const quote = [t0, t1].find((t) => t === WETH || t === USDC);
      const token = quote === t0 ? t1 : t0;
      if (!quote || token === WETH || token === USDC || seen.has(token)) return null;
      seen.add(token);
      return { token, quote, pool: x.pool, dex: x.dex, block: x.log.blockNumber as bigint };
    })
    .filter(Boolean)
    .sort((a: any, b: any) => (b.block > a.block ? 1 : -1))
    .slice(0, max) as { token: string; quote: string; pool: Address; dex: string; block: bigint }[];
  if (!cands.length) return [];
  const eth = await cryptoPrice("ETH").then((p: any) => Number(p?.price_usd)).catch(() => NaN);
  const now = Date.now();
  const out = await Promise.all(cands.map(async (c) => {
    const v4 = c.dex === "uniswap_v4";
    const [bal, symbol, name] = await Promise.all([
      v4 ? null : client.readContract({ address: c.quote as Address, abi: erc20, functionName: "balanceOf", args: [c.pool] }).catch(() => null),
      client.readContract({ address: c.token as Address, abi: erc20, functionName: "symbol" }).catch(() => null),
      client.readContract({ address: c.token as Address, abi: erc20, functionName: "name" }).catch(() => null),
    ]);
    const q = bal == null ? null : c.quote === USDC ? Number(bal) / 1e6 : (Number(bal) / 1e18) * eth;
    // Both sides of a fresh pool are seeded together, so the pool holds about twice its quote side.
    const liq = q != null && Number.isFinite(q) ? Math.round(q * 2) : null;
    const ageMs = Number(BigInt(head) - c.block) * BLOCK_SECONDS * 1000;
    return {
      address: c.token, pool_address: c.pool, name: name ?? null, symbol: symbol ?? null, dex: c.dex,
      created_at: new Date(now - ageMs).toISOString(), liquidity_usd: liq, fdv_usd: null, volume_24h: null,
    } as NewPool;
  }));
  return out;
}
