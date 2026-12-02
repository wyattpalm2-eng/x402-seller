/**
 * v4.ts: Uniswap V4 on Base: find a token's native-ETH pool and simulate a buy and sell through it.
 *
 * Why: most new Base tokens now launch on Uniswap V4 (Clanker, Zora and others), and V4 keeps every
 * pool inside one PoolManager contract, so the V2/V3 simulator in honeypot.ts cannot see them.
 *
 * Finding the pool: PoolManager emits Initialize(id, currency0, currency1, fee, tickSpacing, hooks,
 * ...) once per pool; with currency0 = address(0) (native ETH) and currency1 = the token, a
 * topic-filtered log search over the last few days finds launch pools cheaply. The deepest is picked
 * by StateView.getLiquidity.
 *
 * Simulating (eth_simulateV1, nothing is broadcast): buy through the Universal Router's V4_SWAP
 * command (SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL) paying native ETH, read the balance, approve
 * Permit2 and the router, sell everything back. Taxes come from PoolManager's Swap event:
 *   buy tax  = 1 - received / (tokens the pool paid out)
 *   sell tax = 1 - (tokens the pool took in) / (tokens sent)
 */
import { decodeEventLog, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, parseAbiItem, type Address, type Hex } from "viem";

const RPCS = ["https://base-rpc.publicnode.com", "https://mainnet.base.org"];
const POOL_MANAGER = "0x498581ff718922c3f8e6a244956af099b2652b2b";
const UNIVERSAL_ROUTER = "0x6ff5693b99212da76ad316178a184ab56d299b43" as Address;
const PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3" as Address;
const STATE_VIEW = "0xa3c0c9b65bad0b08107aa264b0f3db444b867a71" as Address;
const ME = "0x5ce5ce5ce5ce5ce5ce5ce5ce5ce5ce5ce5ce5ce5" as Address;
const NATIVE = "0x0000000000000000000000000000000000000000" as Address;
const INIT_TOPIC = keccak256(new TextEncoder().encode("Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)"));
const SWAP_EV = parseAbiItem("event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)");
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);
const permit2 = parseAbi(["function approve(address token, address spender, uint160 amount, uint48 expiration)"]);
const ur = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const stateView = parseAbi(["function getLiquidity(bytes32 poolId) view returns (uint128)"]);
const SWAP_EXACT_IN_SINGLE = 0x06, SETTLE_ALL = 0x0c, TAKE_ALL = 0x0f, V4_SWAP = 0x10;

export type PoolKey = { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address; id: Hex };

async function rpc(method: string, params: unknown[]): Promise<any> {
  let last: any;
  for (const u of RPCS) {
    try {
      const r = await fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
      const j: any = await r.json();
      if (j.error) { last = new Error(j.error.message); continue; }
      return j.result;
    } catch (e) { last = e; }
  }
  throw last ?? new Error("rpc failed");
}

const keyCache = new Map<string, PoolKey | null>();

/** The deepest native-ETH V4 pool for `token` created in the last `days` days, or null. */
export async function findV4Pool(token: string, days = 3): Promise<PoolKey | null> {
  const t = token.toLowerCase();
  if (keyCache.has(t)) return keyCache.get(t)!;
  const head = parseInt(await rpc("eth_blockNumber", []), 16);
  const span = Math.round((days * 86400) / 0.2), step = 50_000;
  const topicToken = "0x" + t.slice(2).padStart(64, "0"), topicNative = "0x" + "0".repeat(64);
  const ranges: [number, number][] = [];
  for (let to = head; to > head - span; to -= step) ranges.push([Math.max(head - span, to - step + 1), to]);
  const keys: PoolKey[] = [];
  for (let i = 0; i < ranges.length; i += 8) {
    const got = await Promise.all(ranges.slice(i, i + 8).map(([a, b]) => rpc("eth_getLogs", [{ address: POOL_MANAGER, topics: [INIT_TOPIC, null, topicNative, topicToken], fromBlock: "0x" + a.toString(16), toBlock: "0x" + b.toString(16) }]).catch(() => [])));
    for (const logs of got) for (const l of logs) {
      const d = l.data.slice(2);
      const fee = parseInt(d.slice(0, 64), 16), ts = Number(BigInt.asIntN(24, BigInt("0x" + d.slice(64, 128)))), hooks = ("0x" + d.slice(128 + 24, 192)) as Address;
      keys.push({ currency0: NATIVE, currency1: t as Address, fee, tickSpacing: ts, hooks, id: l.topics[1] });
    }
    if (keys.length) break; // newest ranges first: the launch pool is usually recent
  }
  if (!keys.length) { keyCache.set(t, null); return null; }
  let best: PoolKey | null = null, bestLiq = -1n;
  for (const k of keys.slice(0, 6)) {
    const liq = BigInt(await rpc("eth_call", [{ to: STATE_VIEW, data: encodeFunctionData({ abi: stateView, functionName: "getLiquidity", args: [k.id] }) }, "latest"]).catch(() => "0x0"));
    if (liq > bestLiq) { bestLiq = liq; best = k; }
  }
  if (bestLiq <= 0n) best = null;
  keyCache.set(t, best);
  if (keyCache.size > 2000) keyCache.delete(keyCache.keys().next().value as string);
  return best;
}

function swapInput(key: PoolKey, zeroForOne: boolean, amountIn: bigint): Hex {
  const pk = { currency0: key.currency0, currency1: key.currency1, fee: key.fee, tickSpacing: key.tickSpacing, hooks: key.hooks };
  const actions = ("0x" + [SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL].map((a) => a.toString(16).padStart(2, "0")).join("")) as Hex;
  const swapParams = encodeAbiParameters(
    [{ type: "tuple", components: [
      { name: "poolKey", type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] },
      { name: "zeroForOne", type: "bool" }, { name: "amountIn", type: "uint128" }, { name: "amountOutMinimum", type: "uint128" }, { name: "hookData", type: "bytes" },
    ] }],
    [{ poolKey: pk, zeroForOne, amountIn, amountOutMinimum: 0n, hookData: "0x" }],
  );
  const [cin, cout] = zeroForOne ? [key.currency0, key.currency1] : [key.currency1, key.currency0];
  const settle = encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [cin, amountIn]);
  const take = encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [cout, 0n]);
  return encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], [actions, [swapParams, settle, take]]);
}

function poolSwap(logs: any[], id: Hex): { amount0: bigint; amount1: bigint } | null {
  for (const l of logs ?? []) {
    if (String(l.address).toLowerCase() !== POOL_MANAGER || String(l.topics?.[1]).toLowerCase() !== id.toLowerCase()) continue;
    try { const d: any = decodeEventLog({ abi: [SWAP_EV], data: l.data, topics: l.topics }); return { amount0: BigInt(d.args.amount0), amount1: BigInt(d.args.amount1) }; } catch { /* other event */ }
  }
  return null;
}

/** Buy-then-sell simulation through a V4 native-ETH pool. Shapes its result like honeypot.ts. */
export async function simulateV4(token: string, key: PoolKey, amountEth = 0.01) {
  const tok = token.toLowerCase() as Address;
  const amountIn = BigInt(Math.floor(amountEth * 1e18));
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const buyData = encodeFunctionData({ abi: ur, functionName: "execute", args: [("0x" + V4_SWAP.toString(16)) as Hex, [swapInput(key, true, amountIn)], deadline] });
  const bal = { from: ME, to: tok, data: encodeFunctionData({ abi: erc20, functionName: "balanceOf", args: [ME] }) };
  const state = { [ME]: { balance: "0x" + (10n ** 24n).toString(16) } };
  const buy = { from: ME, to: UNIVERSAL_ROUTER, value: "0x" + amountIn.toString(16), data: buyData };
  const base = { pool: key.id, dex: `uniswap_v4_${key.fee / 10000}%${key.hooks !== NATIVE ? "_hooked" : ""}`, amount_in_native: amountEth, source: "simulation (eth_simulateV1)" as const };

  const first: any[] = await rpc("eth_simulateV1", [{ blockStateCalls: [{ stateOverrides: state, calls: [buy, bal] }] }, "latest"]);
  const [buyRes, balRes] = first[0].calls;
  if (buyRes.status !== "0x1") return { ...base, simulated: true, is_honeypot: false, buy_ok: false, sell_ok: false, buy_tax: null, sell_tax: null, buy_gas: null, sell_gas: null, reason: "buy reverted (trading may be disabled or restricted)" };
  const got = BigInt(balRes.returnData);
  const s1 = poolSwap(buyRes.logs, key.id);
  const poolOut = s1 ? (s1.amount1 > 0n ? s1.amount1 : -s1.amount1) : null;
  const clamp = (x: number) => Number(Math.min(1, Math.max(0, x)).toFixed(4));
  const buyTax = poolOut && poolOut > 0n ? clamp(1 - Number(got) / Number(poolOut)) : null;
  if (got === 0n) return { ...base, simulated: true, is_honeypot: true, buy_ok: true, sell_ok: false, buy_tax: 1, sell_tax: null, buy_gas: Number(buyRes.gasUsed), sell_gas: null, reason: "buy delivered no tokens" };

  const approveP2 = { from: ME, to: tok, data: encodeFunctionData({ abi: erc20, functionName: "approve", args: [PERMIT2, (1n << 256n) - 1n] }) };
  const approveUR = { from: ME, to: PERMIT2, data: encodeFunctionData({ abi: permit2, functionName: "approve", args: [tok, UNIVERSAL_ROUTER, (1n << 160n) - 1n, Number(deadline)] }) };
  const sell = { from: ME, to: UNIVERSAL_ROUTER, data: encodeFunctionData({ abi: ur, functionName: "execute", args: [("0x" + V4_SWAP.toString(16)) as Hex, [swapInput(key, false, got)], deadline] }) };
  // The sell goes in a later block: many launch tokens refuse a sell in the same block as the buy
  // (anti-bot rules), which no real trader would hit.
  const second: any[] = await rpc("eth_simulateV1", [{ blockStateCalls: [{ stateOverrides: state, calls: [buy] }, { calls: [approveP2, approveUR] }, { calls: [sell] }] }, "latest"]);
  const sellRes = second[2].calls[0];
  if (sellRes.status !== "0x1") return { ...base, simulated: true, is_honeypot: true, buy_ok: true, sell_ok: false, buy_tax: buyTax, sell_tax: null, buy_gas: Number(buyRes.gasUsed), sell_gas: null, reason: "sell reverted after a successful buy" };
  const s2 = poolSwap(sellRes.logs, key.id);
  const poolIn = s2 ? (s2.amount1 < 0n ? -s2.amount1 : s2.amount1) : null;
  const sellTax = poolIn != null ? clamp(1 - Number(poolIn) / Number(got)) : null;
  const ethBack = s2 ? (s2.amount0 < 0n ? -s2.amount0 : s2.amount0) : null; // ETH is currency0
  return { ...base, simulated: true, is_honeypot: sellTax != null && sellTax >= 0.9, buy_ok: true, sell_ok: true, buy_tax: buyTax, sell_tax: sellTax,
    buy_gas: Number(buyRes.gasUsed), sell_gas: Number(sellRes.gasUsed), reason: sellTax != null && sellTax >= 0.9 ? "sell tax of 90% or more" : null,
    tokens_received_raw: got.toString(), native_in: amountEth, native_out: ethBack != null ? Number(ethBack) / 1e18 : null };
}
