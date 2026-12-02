/**
 * honeypot.ts: our own buy/sell simulation, replacing honeypot.is.
 *
 * Why: honeypot.is's API terms say users are "expressly prohibited from reselling, leasing, or
 * sublicensing the API" (docs.honeypot.is/terms, read 2026-12-02), and its result was folded into
 * every paid rug check. The same test can be run against a public node: `eth_simulateV1` executes a
 * sequence of calls in one simulated block without broadcasting anything.
 *
 * The simulation: a throwaway address is given native coin by state override, buys a small amount
 * of the token through the DEX's own router, approves the router, sells everything back, and we read
 * the balances and the pool's Swap events.
 *   buy tax  = 1 - (tokens that reached the wallet) / (tokens the pool sent out)
 *   sell tax = 1 - (tokens that reached the pool)   / (tokens the wallet sent)
 *   honeypot = the buy works but the sell reverts or returns nothing
 * Only pools quoted in the chain's wrapped native coin are simulated (WETH, or WPOL on Polygon), on
 * Uniswap V2/V3, SushiSwap, QuickSwap, Aerodrome and Velodrome, plus Uniswap V4 native-ETH pools on
 * Base (src/v4.ts). Anything else returns null
 * (unknown, never "safe").
 */
import { decodeEventLog, encodeFunctionData, parseAbi, parseAbiItem, type Address, type Hex } from "viem";
import { chainMeta, dexChainKey, onchainMarket } from "./dexchain.js";
import { findV4Pool, simulateV4 } from "./v4.js";

const ME = "0x5ce5ce5ce5ce5ce5ce5ce5ce5ce5ce5ce5ce5ce5" as Address; // a throwaway address that only exists inside the simulation
const MAX = (1n << 256n) - 1n;
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);
const v2Router = parseAbi([
  "function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable",
  "function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
]);
const v3Router = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256)",
]);
const solRouter = parseAbi([
  "function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, (address from, address to, bool stable, address factory)[] routes, address to, uint256 deadline) payable",
  "function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, (address from, address to, bool stable, address factory)[] routes, address to, uint256 deadline)",
]);
const SWAPS = [
  parseAbiItem("event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)"),
  parseAbiItem("event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)"),
  parseAbiItem("event Swap(address indexed sender, address indexed to, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out)"),
];
const token0Abi = parseAbi(["function token0() view returns (address)"]);

type Routers = { v2: Record<string, Address>; v3: Address; solidly?: { router: Address; factory: Address; dex: string } };
const ROUTERS: Record<string, Routers> = {
  base: { v2: { uniswap_v2: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24" }, v3: "0x2626664c2603336E57B271c5C0b26F421741e481", solidly: { router: "0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43", factory: "0x420DD381b31aEf6683db6B902084cB0FFECe40Da", dex: "aerodrome" } },
  ethereum: { v2: { uniswap_v2: "0x7a250d5630B4cF539739dF2C5dAcB4c659F2488D", sushiswap: "0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F" }, v3: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45" },
  arbitrum: { v2: { sushiswap: "0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506" }, v3: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45" },
  optimism: { v2: {}, v3: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45", solidly: { router: "0xa062aE8A9c5e11aaA026fc2670B0D65cCc8B2858", factory: "0xF1046053aa5682b4F9a81b5481394DA16BE5FF5a", dex: "velodrome" } },
  polygon: { v2: { quickswap: "0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff", sushiswap: "0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506" }, v3: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45" },
};

// Lower-case every router/factory address so viem's checksum validation never rejects one.
for (const r of Object.values(ROUTERS)) {
  for (const k of Object.keys(r.v2)) r.v2[k] = r.v2[k].toLowerCase() as Address;
  r.v3 = r.v3.toLowerCase() as Address;
  if (r.solidly) { r.solidly.router = r.solidly.router.toLowerCase() as Address; r.solidly.factory = r.solidly.factory.toLowerCase() as Address; }
}

async function rpc(urls: string[], method: string, params: unknown[]): Promise<any> {
  let last: any;
  for (const u of urls) {
    try {
      const r = await fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
      const j: any = await r.json();
      if (j.error) { last = new Error(j.error.message); continue; }
      return j.result;
    } catch (e) { last = e; }
  }
  throw last ?? new Error("rpc failed");
}

export type SimResult = {
  simulated: boolean; is_honeypot: boolean; buy_ok: boolean; sell_ok: boolean;
  buy_tax: number | null; sell_tax: number | null; buy_gas: number | null; sell_gas: number | null;
  pool: string; dex: string; amount_in_native: number; reason: string | null; source: "simulation (eth_simulateV1)";
  tokens_received_raw?: string; native_in?: number; native_out?: number | null;
};

/** Simulated buy and sell of `token` on its deepest native-quoted pool. null = could not simulate. */
/** `amountNative`: trade size in the chain's native coin (default: ~0.5% of the pool, capped). */
export async function simulateTrade(chain: string, token: string, amountNative?: number): Promise<SimResult | null> {
  const key = dexChainKey(chain);
  const meta = key ? chainMeta(key) : null;
  const routers = key ? ROUTERS[key] : null;
  if (!key || !meta || !routers || !/^0x[0-9a-fA-F]{40}$/.test(token)) return null;
  const tok = token as Address;
  const m = await onchainMarket(token, key, { activity: false, age: false }).catch(() => null);
  const native = meta.native.toLowerCase();
  const pool = (m?.pools ?? []).find((p: any) => String(p.quote).toLowerCase() === native && p.kind !== "cl"
    && (p.kind === "v3" || (p.kind === "solidly" && routers.solidly && String(p.dex).startsWith(routers.solidly.dex)) || (p.kind === "v2" && routers.v2[p.dex])));
  if (!pool) {
    // No V2/V3/Solidly pool against the native coin: on Base, new launches are usually Uniswap V4.
    if (key !== "base") return null;
    const v4 = await findV4Pool(token).catch(() => null);
    return v4 ? (simulateV4(token, v4, amountNative ?? 0.01).catch(() => null) as Promise<SimResult | null>) : null;
  }

  // Spend about 0.5% of the pool's native reserve, capped at 0.05 of the native coin (WETH/WPOL),
  // so the trade is small enough not to be distorted by slippage but large enough to show taxes.
  const reserve = Number(pool.quote_reserve) || 0;
  const amt = amountNative ?? Math.max(1e-6, Math.min(meta.nativeSymbol === "WPOL" ? 50 : 0.05, reserve * 0.005));
  const amountIn = BigInt(Math.floor(amt * 1e18));
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  let router: Address, buyData: Hex, sellData = (bal: bigint): Hex => "0x";
  if (pool.kind === "v3") {
    const fee = Math.round(parseFloat(String(pool.dex).split("_").pop()!) * 10000);
    router = routers.v3;
    buyData = encodeFunctionData({ abi: v3Router, functionName: "exactInputSingle", args: [{ tokenIn: meta.native, tokenOut: tok, fee, recipient: ME, amountIn, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }] });
    sellData = (bal) => encodeFunctionData({ abi: v3Router, functionName: "exactInputSingle", args: [{ tokenIn: tok, tokenOut: meta.native, fee, recipient: ME, amountIn: bal, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }] });
  } else if (pool.kind === "solidly") {
    const s = routers.solidly!, stable = String(pool.dex).endsWith("_stable");
    router = s.router;
    buyData = encodeFunctionData({ abi: solRouter, functionName: "swapExactETHForTokensSupportingFeeOnTransferTokens", args: [0n, [{ from: meta.native, to: tok, stable, factory: s.factory }], ME, deadline] });
    sellData = (bal) => encodeFunctionData({ abi: solRouter, functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens", args: [bal, 0n, [{ from: tok, to: meta.native, stable, factory: s.factory }], ME, deadline] });
  } else {
    router = routers.v2[pool.dex];
    buyData = encodeFunctionData({ abi: v2Router, functionName: "swapExactETHForTokensSupportingFeeOnTransferTokens", args: [0n, [meta.native, tok], ME, deadline] });
    sellData = (bal) => encodeFunctionData({ abi: v2Router, functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens", args: [bal, 0n, [tok, meta.native], ME, deadline] });
  }
  const balCall = { from: ME, to: tok, data: encodeFunctionData({ abi: erc20, functionName: "balanceOf", args: [ME] }) };
  const approve = { from: ME, to: tok, data: encodeFunctionData({ abi: erc20, functionName: "approve", args: [router, MAX] }) };
  const state = { [ME]: { balance: "0x" + (10n ** 24n).toString(16) } };
  const token0 = ((await rpc(meta.rpcs, "eth_call", [{ to: pool.address, data: encodeFunctionData({ abi: token0Abi, functionName: "token0" }) }, "latest"])) as string).slice(-40).toLowerCase();
  const tokenIs0 = token0 === tok.slice(2).toLowerCase();

  // Step 1: buy, then read the balance. Step 2 (needs the exact balance): sell it all.
  const first: any[] = await rpc(meta.rpcs, "eth_simulateV1", [{ blockStateCalls: [{ stateOverrides: state, calls: [
    { from: ME, to: router, value: "0x" + amountIn.toString(16), data: buyData }, balCall,
  ] }] }, "latest"]);
  const [buyRes, balRes] = first[0].calls;
  const base = { pool: pool.address, dex: pool.dex, amount_in_native: amt, source: "simulation (eth_simulateV1)" as const };
  if (buyRes.status !== "0x1") {
    return { ...base, simulated: true, is_honeypot: false, buy_ok: false, sell_ok: false, buy_tax: null, sell_tax: null, buy_gas: null, sell_gas: null, reason: "buy reverted (trading may be disabled or restricted)" };
  }
  const got = BigInt(balRes.returnData);
  const poolOut = swapAmount(buyRes.logs, pool.address, tokenIs0, "out");
  const buyTax = poolOut && poolOut > 0n ? clampTax(1 - Number(got) / Number(poolOut)) : null;
  if (got === 0n) {
    return { ...base, simulated: true, is_honeypot: true, buy_ok: true, sell_ok: false, buy_tax: 1, sell_tax: null, buy_gas: Number(buyRes.gasUsed), sell_gas: null, reason: "buy delivered no tokens" };
  }

  const second: any[] = await rpc(meta.rpcs, "eth_simulateV1", [{ blockStateCalls: [{ stateOverrides: state, calls: [
    { from: ME, to: router, value: "0x" + amountIn.toString(16), data: buyData }, approve, { from: ME, to: router, data: sellData(got) }, balCall,
  ] }] }, "latest"]);
  const sellRes = second[0].calls[2];
  if (sellRes.status !== "0x1") {
    return { ...base, simulated: true, is_honeypot: true, buy_ok: true, sell_ok: false, buy_tax: buyTax, sell_tax: null, buy_gas: Number(buyRes.gasUsed), sell_gas: null, reason: "sell reverted after a successful buy" };
  }
  const poolIn = swapAmount(sellRes.logs, pool.address, tokenIs0, "in");
  const sellTax = poolIn != null ? clampTax(1 - Number(poolIn) / Number(got)) : null;
  // Native coin the pool paid back on the sell (the quote side of the user's swap).
  const nativeBack = swapAmount(sellRes.logs, pool.address, !tokenIs0, "out");
  return { ...base, simulated: true, is_honeypot: sellTax != null && sellTax >= 0.9, buy_ok: true, sell_ok: true, buy_tax: buyTax, sell_tax: sellTax,
    buy_gas: Number(buyRes.gasUsed), sell_gas: Number(sellRes.gasUsed), reason: sellTax != null && sellTax >= 0.9 ? "sell tax of 90% or more" : null,
    tokens_received_raw: got.toString(), native_in: amt, native_out: nativeBack != null ? Number(nativeBack) / 1e18 : null };
}

const clampTax = (x: number) => Number(Math.min(1, Math.max(0, x)).toFixed(4));

/**
 * Token amount the pool sent out ("out") or received ("in") in this call's Swap events. Taxed tokens
 * often sell their collected tax into the same pool during a user's sell ("swap back"), so the logs
 * can hold several Swaps on the pool: the user's own trade is the largest one in that direction.
 */
function swapAmount(logs: any[], poolAddr: string, tokenIs0: boolean, dir: "in" | "out"): bigint | null {
  let best: bigint | null = null;
  for (const l of logs ?? []) {
    if (String(l.address).toLowerCase() !== poolAddr.toLowerCase()) continue;
    for (const ev of SWAPS) {
      try {
        const d: any = decodeEventLog({ abi: [ev], data: l.data, topics: l.topics });
        let v: bigint;
        if ("amount0" in d.args) {
          const x = BigInt(tokenIs0 ? d.args.amount0 : d.args.amount1); // + into pool, - out of pool
          v = dir === "out" ? (x < 0n ? -x : 0n) : (x > 0n ? x : 0n);
        } else {
          v = BigInt(dir === "out" ? (tokenIs0 ? d.args.amount0Out : d.args.amount1Out) : (tokenIs0 ? d.args.amount0In : d.args.amount1In));
        }
        if (best == null || v > best) best = v;
        break;
      } catch { /* not this event shape */ }
    }
  }
  return best;
}
