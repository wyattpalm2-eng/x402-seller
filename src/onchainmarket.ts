/**
 * On-chain market fallback for Base tokens: price and pool liquidity read straight from the DEX
 * contracts over a public RPC, used when DexScreener is rate-limiting us.
 *
 * Why: Render's free tier egresses through a shared IP, and DexScreener 429s it for minutes at a
 * time. Paid /vet and /verdict calls then answered "market: data source busy" at low confidence.
 * The RPC path has no such shared quota for these reads.
 *
 * Coverage: Uniswap V2, Uniswap V3 (0.05/0.3/1%) and Aerodrome (volatile + stable) pools against
 * WETH and USDC. Uniswap V4 pools (singleton PoolManager) are not covered. Volume and price change
 * are not available on-chain cheaply, so they come back null and the result says so.
 */
import { createPublicClient, fallback, http, parseAbi, type Address } from "viem";
import { base } from "viem/chains";
import { cryptoPrice } from "./data.js";

const client = createPublicClient({
  chain: base,
  transport: fallback([http("https://base-rpc.publicnode.com", { timeout: 8000 }), http("https://mainnet.base.org", { timeout: 8000 })]),
  batch: { multicall: true },
});

const WETH: Address = "0x4200000000000000000000000000000000000006";
const USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const UNI_V2_FACTORY: Address = "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6";
const UNI_V3_FACTORY: Address = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
const AERO_FACTORY: Address = "0x420DD381b31aEf6683db6B902084cB0FFECe40Da";
const ZERO = "0x0000000000000000000000000000000000000000";

const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function name() view returns (string)",
]);
const v2Factory = parseAbi(["function getPair(address,address) view returns (address)"]);
const v3Factory = parseAbi(["function getPool(address,address,uint24) view returns (address)"]);
const aeroFactory = parseAbi(["function getPool(address,address,bool) view returns (address)"]);
const v3Pool = parseAbi(["function slot0() view returns (uint160 sqrtPriceX96, int24, uint16, uint16, uint16, uint8, bool)", "function token0() view returns (address)"]);

type Pool = { address: Address; dex: string; quote: Address; kind: "v2" | "v3" };

async function findPools(token: Address): Promise<Pool[]> {
  const calls: { p: Promise<Address>; dex: string; quote: Address; kind: "v2" | "v3" }[] = [];
  for (const quote of [WETH, USDC]) {
    calls.push({ p: client.readContract({ address: UNI_V2_FACTORY, abi: v2Factory, functionName: "getPair", args: [token, quote] }), dex: "uniswap_v2", quote, kind: "v2" });
    for (const fee of [500, 3000, 10000])
      calls.push({ p: client.readContract({ address: UNI_V3_FACTORY, abi: v3Factory, functionName: "getPool", args: [token, quote, fee] }), dex: `uniswap_v3_${fee / 10000}%`, quote, kind: "v3" });
    for (const stable of [false, true])
      calls.push({ p: client.readContract({ address: AERO_FACTORY, abi: aeroFactory, functionName: "getPool", args: [token, quote, stable] }), dex: stable ? "aerodrome_stable" : "aerodrome", quote, kind: "v2" });
  }
  const res = await Promise.allSettled(calls.map((c) => c.p));
  return res.flatMap((r, i) => (r.status === "fulfilled" && r.value && r.value !== ZERO ? [{ address: r.value, dex: calls[i].dex, quote: calls[i].quote, kind: calls[i].kind }] : []));
}

/** Best Base pool for a token, priced and sized from chain state. null when no WETH/USDC pool exists. */
export async function onchainSnapshot(address: string) {
  const token = address as Address;
  const [pools, decimals, symbol, name, eth] = await Promise.all([
    findPools(token),
    client.readContract({ address: token, abi: erc20, functionName: "decimals" }),
    client.readContract({ address: token, abi: erc20, functionName: "symbol" }).catch(() => null),
    client.readContract({ address: token, abi: erc20, functionName: "name" }).catch(() => null),
    cryptoPrice("ETH").then((p: any) => Number(p?.price_usd ?? p?.price)).catch(() => NaN),
  ]);
  if (!pools.length) return null;
  const quoteUsd = (q: Address) => (q === USDC ? 1 : eth);
  const quoteDec = (q: Address) => (q === USDC ? 6 : 18);

  const read = await Promise.allSettled(pools.map(async (p) => {
    const [qBal, tBal] = await Promise.all([
      client.readContract({ address: p.quote, abi: erc20, functionName: "balanceOf", args: [p.address] }),
      client.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [p.address] }),
    ]);
    const q = Number(qBal) / 10 ** quoteDec(p.quote);
    const t = Number(tBal) / 10 ** Number(decimals);
    let priceInQuote: number | null = null;
    if (p.kind === "v3") {
      const [slot0, token0] = await Promise.all([
        client.readContract({ address: p.address, abi: v3Pool, functionName: "slot0" }),
        client.readContract({ address: p.address, abi: v3Pool, functionName: "token0" }),
      ]);
      const ratio = (Number(slot0[0]) / 2 ** 96) ** 2; // token1 per token0, raw units
      const tokenIs0 = token0.toLowerCase() === token.toLowerCase();
      const raw = tokenIs0 ? ratio : 1 / ratio; // quote per token, raw units
      priceInQuote = raw * 10 ** (Number(decimals) - quoteDec(p.quote));
    } else if (t > 0) {
      priceInQuote = q / t;
    }
    return { ...p, qUsd: q * quoteUsd(p.quote), tokenBal: t, price: priceInQuote != null ? priceInQuote * quoteUsd(p.quote) : null };
  }));
  const ok = read.flatMap((r) => (r.status === "fulfilled" && Number.isFinite(r.value.qUsd) ? [r.value] : []));
  if (!ok.length) return null;
  // Price from the pool holding the most quote-side value: a near-empty pool can carry an absurd
  // price (seen on a dust AERO V3 pool), so no pool is valued at its own price unless it agrees.
  const ref = ok.reduce((a, b) => (b.qUsd > a.qUsd ? b : a));
  const refPrice = ref.price != null && Number.isFinite(ref.price) && ref.price > 0 ? ref.price : null;
  const sized = ok.map((p) => ({ ...p, liq: p.qUsd + (refPrice != null ? p.tokenBal * refPrice : p.qUsd) }));
  const best = sized.reduce((a, b) => (b.liq > a.liq ? b : a));
  return {
    query: address,
    chain: "base",
    token: { symbol, name, address },
    quote: best.quote === USDC ? "USDC" : "WETH",
    price_usd: refPrice != null ? Number(refPrice.toPrecision(6)) : null,
    liquidity_usd: Math.round(best.liq),
    volume_24h: null,
    price_change_pct: { m5: null, h1: null, h6: null, h24: null },
    fdv: null,
    market_cap: null,
    txns_24h: null,
    dex: best.dex,
    pair_address: best.address,
    url: null,
    pairs_considered: ok.length,
    source: "onchain",
    note: "DexScreener was unavailable; price and liquidity were read from the pool contracts on Base (Uniswap V2/V3, Aerodrome). Volume and price change are not available from this source.",
    as_of: new Date().toISOString(),
  };
}
