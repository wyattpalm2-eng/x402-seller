/**
 * venue.ts: which chain gives the most tokens for the same trade, gas included.
 *
 * The same token often trades on several chains (Ethereum, Base, Optimism, Arbitrum, Polygon) at
 * different depths and gas costs. This simulates the same USD buy on every chain where we can find
 * the token (eth_simulateV1, nothing broadcast) and ranks the chains by effective price after gas:
 * tokens actually received, the gas the buy used at the current gas price, and the price impact.
 *
 * Finding the token on each chain: the Superchain token list (per-chain addresses for the same
 * token) plus every token our reader has seen, matched by symbol; if a chain has several candidates
 * the deepest pool wins. Copycats reuse symbols, so a chain whose price differs from the median by
 * more than 15% is flagged as possibly a different token. L2 data fees (a few cents) are not counted.
 */
import { chainMeta, dexChainKey, gasPriceWei, onchainMarket, quotePriceUsd, DEX_CHAINS } from "./dexchain.js";
import { simulateTrade } from "./honeypot.js";
import { searchTokens } from "./tokenindex.js";

export async function bestVenue(input: { symbol?: string; token?: string; chain?: string }, sizeUsd = 1000) {
  let symbol = input.symbol?.trim() ?? null;
  if (!symbol && input.token) {
    const k = dexChainKey(input.chain ?? "base");
    const m: any = k ? await onchainMarket(input.token, k, { activity: false, age: false }).catch(() => null) : null;
    symbol = m?.token?.symbol ?? null;
  }
  if (!symbol) return null;
  // Candidates per chain: exact symbol matches, token-list entries first.
  const found = await searchTokens(symbol, undefined, 40);
  const perChain = new Map<string, string[]>();
  for (const e of found) {
    if (e.symbol.toUpperCase() !== symbol.toUpperCase() || !DEX_CHAINS.includes(e.chain)) continue;
    const list = perChain.get(e.chain) ?? []; if (list.length < 3) list.push(e.address); perChain.set(e.chain, list);
  }
  if (input.token && input.chain) { const k = dexChainKey(input.chain); if (k) perChain.set(k, [input.token.toLowerCase(), ...(perChain.get(k) ?? []).filter((a) => a !== input.token!.toLowerCase())]); }
  if (!perChain.size) return null;

  const rows: any[] = [];
  for (const [chain, addrs] of perChain) {
    // The deepest pool among this chain's candidates.
    const markets = (await Promise.all(addrs.map((a) => onchainMarket(a, chain, { activity: false, age: false }).catch(() => null)))).filter(Boolean) as any[];
    const m = markets.sort((a, b) => (b.liquidity_usd ?? 0) - (a.liquidity_usd ?? 0))[0];
    if (!m?.price_usd) { rows.push({ chain, available: false, reason: "no pool against the chain's main coin or a stablecoin" }); continue; }
    const meta = chainMeta(chain)!;
    const [nativeUsd, gas] = await Promise.all([quotePriceUsd(chain, meta.native), gasPriceWei(chain)]);
    if (!nativeUsd) { rows.push({ chain, available: false, reason: "could not price the native coin" }); continue; }
    const sim: any = await simulateTrade(chain, m.token.address, sizeUsd / nativeUsd).catch(() => null);
    if (!sim?.buy_ok || !sim.tokens_received_raw) { rows.push({ chain, token_address: m.token.address, available: false, reason: sim?.reason ?? "could not simulate a buy (no pool against the native coin)" }); continue; }
    const tokens = Number(sim.tokens_received_raw) / 10 ** Number(m.token.decimals ?? 18);
    const gasUsd = gas != null && sim.buy_gas ? (Number(gas) * sim.buy_gas / 1e18) * nativeUsd : null;
    rows.push({
      chain, available: true, token_address: m.token.address, dex: sim.dex, pool_liquidity_usd: m.liquidity_usd,
      tokens_received: Number(tokens.toPrecision(8)), gas_usd: gasUsd != null ? Number(gasUsd.toFixed(4)) : null,
      effective_price_usd: Number(((sizeUsd + (gasUsd ?? 0)) / tokens).toPrecision(6)), mid_price_usd: m.price_usd,
      price_impact_pct: Number((((sizeUsd / tokens) / m.price_usd - 1) * 100).toFixed(3)),
      buy_tax_pct: sim.buy_tax != null ? Number((sim.buy_tax * 100).toFixed(2)) : null, sellable: sim.sell_ok,
    });
  }
  const ok = rows.filter((r) => r.available).sort((a, b) => a.effective_price_usd - b.effective_price_usd);
  if (!ok.length) return { symbol, size_usd: sizeUsd, best: null, venues: rows, as_of: new Date().toISOString() };
  // Reference price from the deepest pool: copycats with the same symbol sit in thin pools.
  const ref = ok.reduce((a, b) => ((b.pool_liquidity_usd ?? 0) > (a.pool_liquidity_usd ?? 0) ? b : a)).mid_price_usd;
  for (const r of ok) if (Math.abs(r.mid_price_usd / ref - 1) > 0.15) r.warning = "price differs from the deepest market by more than 15%: probably a different token with the same symbol";
  const clean = ok.filter((r) => !r.warning);
  const best = clean[0] ?? ok[0];
  const worst = clean[clean.length - 1] ?? best;
  return {
    symbol, size_usd: sizeUsd,
    best: { chain: best.chain, token_address: best.token_address, effective_price_usd: best.effective_price_usd, tokens_received: best.tokens_received },
    saving_vs_worst_pct: clean.length > 1 ? Number(((1 - best.effective_price_usd / worst.effective_price_usd) * 100).toFixed(3)) : null,
    venues: [...ok, ...rows.filter((r) => !r.available)],
    method: "the same USD buy simulated on each chain (eth_simulateV1, nothing broadcast); effective price = (size + gas at the current gas price) / tokens received; L2 data fees not counted",
    as_of: new Date().toISOString(),
  };
}
