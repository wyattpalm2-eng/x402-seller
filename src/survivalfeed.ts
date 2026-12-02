/**
 * survivalfeed.ts: new Base token launches ranked by the probability they survive the next 6 hours.
 *
 * Launch feeds on x402 list new pools with a honeypot flag. This ranks them with our rug model
 * (safety.ts, fit on 3,354 graded launches, accuracy published at /calibration and /truth): each
 * launch gets a calibrated probability that its pool still exists in 6 hours, how often tokens in
 * that band actually survived on our out-of-time test, the live buy/sell simulation result, our
 * on-chain contract scan, and pool liquidity. Pools are read from the DEX factories on Base
 * (Uniswap V2/V3/V4, Aerodrome). Refreshed every 5 minutes in the background.
 */
import { newBasePools } from "./onchainlaunches.js";
import { safetyReport } from "./safety.js";

export async function launchSurvival(hours = 3, max = 12) {
  const pools = await newBasePools(hours, 60).catch(() => []);
  const seen = new Set<string>();
  const cands = pools.filter((p) => { const k = p.address.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, max * 2);
  const rows: any[] = [];
  for (let i = 0; i < cands.length; i += 3) {
    const got = await Promise.all(cands.slice(i, i + 3).map(async (p) => {
      const rep: any = await safetyReport("base", p.address).catch(() => null);
      if (!rep) return null;
      const s = rep.survival ?? {};
      return {
        token: rep.token?.symbol ?? p.symbol ?? null, address: p.address, dex: p.dex, launched: p.created_at,
        p_survive_6h: s.p_survive ?? null, observed_survival_in_band: s.observed_at_this_confidence ?? null,
        verdict: rep.verdict ?? null, honeypot: rep.simulation?.is_honeypot ?? null,
        buy_tax_pct: rep.details?.buy_tax ?? null, sell_tax_pct: rep.details?.sell_tax ?? null,
        liquidity_usd: rep.details?.dex_liquidity_usd ?? p.liquidity_usd ?? null,
        contract_risks: rep.contract_scan?.active_risks ?? null, ownership_renounced: rep.contract_scan?.ownership_renounced ?? null,
        top_flag: rep.red_flags?.[0] ?? null,
      };
    }));
    rows.push(...got.filter(Boolean));
  }
  // Honeypots last; then by survival probability (unknown probability after known ones).
  rows.sort((a, b) => Number(a.honeypot === true) - Number(b.honeypot === true) || (b.p_survive_6h ?? -1) - (a.p_survive_6h ?? -1));
  const out = rows.slice(0, max);
  return {
    chain: "base", window_hours: hours, count: out.length, launches: out,
    model: "rug model fit on 3,354 graded Base launches; p_survive_6h = probability the pool still exists 6 hours from now; accuracy published at /calibration",
    as_of: new Date().toISOString(),
  };
}

let store: { at: number; v: any } | null = null;
let inflight: Promise<any> | null = null;
function refresh(): Promise<any> {
  if (!inflight) inflight = launchSurvival().then((v) => { if (v.count) store = { at: Date.now(), v }; return v; }).finally(() => { inflight = null; });
  return inflight;
}
export async function launchSurvivalCached(): Promise<any> {
  if (store && Date.now() - store.at < 15 * 60_000) return store.v;
  return refresh();
}
if (process.env.NODE_ENV !== "test") {
  setTimeout(() => void refresh().catch(() => {}), 60_000).unref?.();
  setInterval(() => void refresh().catch(() => {}), 5 * 60_000).unref?.();
}
