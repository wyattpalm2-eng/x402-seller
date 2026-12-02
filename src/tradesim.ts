/**
 * tradesim.ts: what a trade of a given size will actually do, measured by simulating it.
 *
 * Slippage tools estimate from order books or x*y=k reserve maths. This executes real buys and sells
 * of several sizes against current pool state (eth_simulateV1, nothing broadcast), so concentrated
 * liquidity (Uniswap V3/V4 ticks), token taxes, pool fees and hooks are all included:
 *   - effective buy price and price impact at each size, against the pool's mid price,
 *   - round-trip loss: buy then sell straight back, what fraction of the money comes home,
 *   - the largest tested size under 1%, 3% and 5% price impact.
 * Chains: Base, Ethereum, Arbitrum, Optimism, Polygon (Uniswap V2/V3, SushiSwap, QuickSwap, Aerodrome,
 * Velodrome; Uniswap V4 on Base). Each size is a separate simulation from a fresh wallet.
 */
import { chainMeta, dexChainKey, onchainMarket, quotePriceUsd } from "./dexchain.js";
import { simulateTrade } from "./honeypot.js";

const DEFAULT_SIZES = [100, 1000, 5000, 25000];

export async function tradeSim(chain: string, token: string, sizesUsd?: number[]) {
  const key = dexChainKey(chain);
  const meta = key ? chainMeta(key) : null;
  if (!key || !meta || !/^0x[0-9a-fA-F]{40}$/.test(token)) return null;
  const sizes = (sizesUsd?.length ? sizesUsd : DEFAULT_SIZES).filter((x) => x > 0 && x <= 1_000_000).slice(0, 6).sort((a, b) => a - b);
  const [m, nativeUsd]: [any, number | null] = await Promise.all([
    onchainMarket(token, key, { activity: false, age: false }).catch(() => null),
    quotePriceUsd(key, meta.native),
  ]);
  if (!m || !nativeUsd || !m.price_usd) return null;
  const dec = Number(m.token?.decimals ?? 18), mid = Number(m.price_usd);

  // Sizes run one at a time: public nodes throttle bursts of simulations.
  const rows: any[] = [];
  for (const usd of sizes) {
    const r: any = await simulateTrade(key, token, usd / nativeUsd).catch(() => null);
    if (!r) { rows.push({ size_usd: usd, simulated: false }); continue; }
    if (!r.buy_ok) { rows.push({ size_usd: usd, simulated: true, buy_ok: false, reason: r.reason }); continue; }
    const tokens = r.tokens_received_raw ? Number(r.tokens_received_raw) / 10 ** dec : null;
    const eff = tokens ? usd / tokens : null;
    const back = r.native_out != null ? r.native_out * nativeUsd : null;
    rows.push({
      size_usd: usd, simulated: true, dex: r.dex,
      tokens_received: tokens != null ? Number(tokens.toPrecision(8)) : null,
      effective_price_usd: eff != null ? Number(eff.toPrecision(6)) : null,
      price_impact_pct: eff != null ? Number(((eff / mid - 1) * 100).toFixed(3)) : null,
      buy_tax_pct: r.buy_tax != null ? Number((r.buy_tax * 100).toFixed(2)) : null,
      sell_ok: r.sell_ok, sell_tax_pct: r.sell_tax != null ? Number((r.sell_tax * 100).toFixed(2)) : null,
      round_trip_back_usd: back != null ? Number(back.toFixed(2)) : null,
      round_trip_loss_pct: back != null ? Number(((1 - back / usd) * 100).toFixed(3)) : null,
      ...(r.reason ? { warning: r.reason } : {}),
    });
  }
  const ok = rows.filter((x) => x.price_impact_pct != null);
  const maxUnder = (pct: number) => {
    const under = ok.filter((x) => x.price_impact_pct <= pct);
    if (!under.length) return { size_usd: null, note: `even the smallest tested size moved the price more than ${pct}%` };
    const best = under[under.length - 1].size_usd;
    return best === ok[ok.length - 1]?.size_usd ? { size_usd: best, note: "the largest size tested; larger may also fit" } : { size_usd: best };
  };
  const sellFails = rows.some((x) => x.simulated && x.buy_ok !== false && x.sell_ok === false);
  return {
    token: { address: token, symbol: m.token?.symbol ?? null, name: m.token?.name ?? null }, chain: key,
    mid_price_usd: mid, native_usd: Number(nativeUsd.toPrecision(6)), pool: { dex: m.dex, address: m.pair_address, liquidity_usd: m.liquidity_usd, ...(m.liquidity_is_estimate ? { liquidity_is_estimate: true } : {}) },
    sizes: rows,
    max_size_usd: { impact_1pct: maxUnder(1), impact_3pct: maxUnder(3), impact_5pct: maxUnder(5) },
    verdict: sellFails ? "do not trade: a simulated sell failed after a successful buy (honeypot behaviour)" : null,
    method: "each size simulated as a real buy then sell (eth_simulateV1 on a public node, nothing broadcast); price impact against the pool's mid price, includes token taxes and pool fees",
    as_of: new Date().toISOString(),
  };
}
