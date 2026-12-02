/**
 * v4market.ts: market data for tokens that trade only in a Uniswap V4 native-ETH pool on Base.
 *
 * Most new Base launches trade only on V4, and dexchain.ts (which reads V2/V3/Solidly pool contracts)
 * found nothing for them, so /vet, /verdict and /onchain/token had no price or liquidity for the
 * tokens people check most. V4 pools live inside the PoolManager singleton; StateView exposes each
 * pool's price (slot0) and active liquidity.
 *   price          exact, from sqrtPriceX96
 *   liquidity_usd  an ESTIMATE: the value of the pool's active-range virtual reserves
 *                  (x = L / sqrtP, y = L * sqrtP), labelled as such
 *   volume, txns   from PoolManager Swap events for the pool id over the last 24 h
 */
import { decodeEventLog, encodeFunctionData, keccak256, parseAbi, parseAbiItem } from "viem";
import { findV4Pool } from "./v4.js";
import { quotePriceUsd } from "./dexchain.js";

const RPC = "https://base-rpc.publicnode.com";
const POOL_MANAGER = "0x498581ff718922c3f8e6a244956af099b2652b2b";
const STATE_VIEW = "0xa3c0c9b65bad0b08107aa264b0f3db444b867a71";
const WETH = "0x4200000000000000000000000000000000000006";
const sv = parseAbi(["function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)", "function getLiquidity(bytes32 poolId) view returns (uint128)"]);
const erc20 = parseAbi(["function decimals() view returns (uint8)", "function symbol() view returns (string)", "function name() view returns (string)", "function totalSupply() view returns (uint256)"]);
const SWAP = parseAbiItem("event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)");
const SWAP_TOPIC = keccak256(new TextEncoder().encode("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)"));

async function rpc(method: string, params: unknown[]): Promise<any> {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
  const j: any = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
const call = (to: string, data: string) => rpc("eth_call", [{ to, data }, "latest"]);
const str = (hex: string) => { try { const b = Buffer.from(hex.slice(2), "hex"); const len = Number(BigInt("0x" + hex.slice(66, 130))); return b.subarray(64, 64 + len).toString("utf8").replace(/\0/g, ""); } catch { return null; } };

export async function v4Market(token: string, opts: { activity?: boolean } = {}) {
  const key = await findV4Pool(token);
  if (!key) return null;
  const t = token.toLowerCase();
  const [slot0, liqHex, decHex, symHex, nameHex, supHex, ethUsd] = await Promise.all([
    call(STATE_VIEW, encodeFunctionData({ abi: sv, functionName: "getSlot0", args: [key.id] })),
    call(STATE_VIEW, encodeFunctionData({ abi: sv, functionName: "getLiquidity", args: [key.id] })),
    call(t, encodeFunctionData({ abi: erc20, functionName: "decimals" })),
    call(t, encodeFunctionData({ abi: erc20, functionName: "symbol" })).catch(() => null),
    call(t, encodeFunctionData({ abi: erc20, functionName: "name" })).catch(() => null),
    call(t, encodeFunctionData({ abi: erc20, functionName: "totalSupply" })).catch(() => null),
    quotePriceUsd("base", WETH),
  ]);
  if (!ethUsd) return null;
  const dec = Number(BigInt(decHex));
  const sqrtP = Number(BigInt("0x" + slot0.slice(2, 66))) / 2 ** 96; // sqrt(token per ETH) in raw units (ETH is currency0)
  const L = Number(BigInt(liqHex));
  const tokenPerEth = sqrtP * sqrtP * 10 ** (18 - dec);
  const priceUsd = tokenPerEth > 0 ? ethUsd / tokenPerEth : null;
  // Active-range virtual reserves: ETH side = L / sqrtP, token side = L * sqrtP (raw units).
  const ethVirtual = sqrtP > 0 ? L / sqrtP / 1e18 : 0, tokVirtual = (L * sqrtP) / 10 ** dec;
  const liqUsd = ethVirtual * ethUsd + (priceUsd ? tokVirtual * priceUsd : 0);

  let act: { vol: number; buys: number; sells: number } | null = null;
  if (opts.activity !== false) {
    try {
      const head = parseInt(await rpc("eth_blockNumber", []), 16) - 3, span = 432_000, step = 50_000;
      const starts: number[] = []; for (let b = head - span; b <= head; b += step) starts.push(b);
      const logs = (await Promise.all(starts.map((b) => rpc("eth_getLogs", [{ address: POOL_MANAGER, topics: [SWAP_TOPIC, key.id], fromBlock: "0x" + b.toString(16), toBlock: "0x" + Math.min(head, b + step - 1).toString(16) }])))).flat();
      let vol = 0, buys = 0, sells = 0;
      for (const l of logs) {
        const d: any = decodeEventLog({ abi: [SWAP], data: l.data, topics: l.topics });
        const eth = Number(d.args.amount0) / 1e18;
        vol += Math.abs(eth) * ethUsd;
        if (Number(d.args.amount1) < 0) buys++; else sells++; // the pool paid out tokens: a buy
      }
      act = { vol, buys, sells };
    } catch { act = null; }
  }
  const supply = supHex ? Number(BigInt(supHex)) / 10 ** dec : null;
  return {
    query: token, chain: "base",
    token: { symbol: symHex ? str(symHex) : null, name: nameHex ? str(nameHex) : null, address: token, decimals: dec },
    quote: "ETH",
    price_usd: priceUsd != null ? Number(priceUsd.toPrecision(6)) : null,
    liquidity_usd: Math.round(liqUsd), liquidity_is_estimate: true,
    volume_24h: act ? Math.round(act.vol) : null,
    price_change_pct: { m5: null, h1: null, h6: null, h24: null },
    fdv: priceUsd != null && supply != null ? Math.round(priceUsd * supply) : null, market_cap: null,
    txns_24h: act ? { buys: act.buys, sells: act.sells } : null,
    pair_created_at: null,
    dex: `uniswap_v4_${key.fee / 10000}%${key.hooks !== "0x0000000000000000000000000000000000000000" ? "_hooked" : ""}`,
    pair_address: key.id,
    pools: [{ dex: "uniswap_v4", kind: "v4", address: key.id, quote: "0x0000000000000000000000000000000000000000", liquidity_usd: Math.round(liqUsd) }],
    pairs_considered: 1, source: "onchain (Uniswap V4 via StateView)",
    note: "Uniswap V4 pool: liquidity is an estimate from the pool's active range.",
    as_of: new Date().toISOString(),
  };
}
