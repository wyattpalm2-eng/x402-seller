/**
 * The rug read for FRESH launches.
 *
 * v3 (2026-12-01, scripts/rug_features_v3.py): boosted trees over the contract/market features plus
 * four signals the server knows when it scores a token. Same honest test as v2: one row per token,
 * trained on the oldest 55%, tested on the newest 1,007 tokens it never saw.
 *   - AUC 0.766 out of time (v2: 0.640)
 *   - tokens it put at p >= 0.7: 95.2% actually rugged within 6h (n=208), 38% of all rugs caught
 *   - stable across seeds, 0.75-0.91 in every walk-forward block
 * The new signals:
 *   reuse    how many times our ledger had already seen this ticker (scammers relaunch under a name)
 *   regime   rug rate of the last 300 outcomes known before this call (rug waves come in batches)
 *   hour     UTC launch hour (scam batches run on schedules; the single strongest signal)
 *   price    log10 price at scoring (a proxy for supply design)
 * It still cannot certify a fresh token as safe: its lowest band rugged ~30% out of time.
 * ESTABLISHED tokens are outside the population and get no probability (see isEstablished).
 *
 * History: v1 advertised AUC 0.954 measured on row splits that leaked copies of a token into
 * both train and test; out of time it was 0.624. v2 (2026-11-30) was the honest refit at 0.641.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { featureMap, type SurvivalInput } from "./survival.js";
import { rawRows } from "./record.js";

type Band = { lo: number; hi: number; n: number; observed_rug: number };
type Tree = { f: number[]; t: number[]; l: number[]; r: number[]; leaf: number[]; v: number[] };
type ModelV3 = {
  version: string; keys: string[]; baseline: number; trees: Tree[]; trained_rows: number; train_base_rug_rate: number;
  regime_window: number;
  out_of_time_test: { test_rows: number; auc: number; auc_previous_model: number; test_bands: Band[];
    avoid_band: { threshold: number; n: number; rugged_pct: number; share_of_rugs_caught_pct: number } };
  check_samples: { x: number[]; p: number }[];
};

const M: ModelV3 = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "survival_model_v3.json"), "utf8"));
export const AVOID_AT = M.out_of_time_test.avoid_band.threshold; // 0.7: rugged 95.2% out of time

function boosted(x: number[]): number {
  let z = M.baseline;
  for (const tr of M.trees) {
    let i = 0;
    while (!tr.leaf[i]) i = x[tr.f[i]] <= tr.t[i] ? tr.l[i] : tr.r[i];
    z += tr.v[i];
  }
  return 1 / (1 + Math.exp(-z));
}

// Refuse to serve a model this code evaluates differently from the trainer.
for (const s of M.check_samples) {
  if (Math.abs(boosted(s.x) - s.p) > 1e-6) throw new Error(`survival_model_v3 parity check failed: ${boosted(s.x)} vs ${s.p}`);
}

const SIX_H = 6 * 3600 * 1000;
/** Rug rate of the last N outcomes whose 6h window had closed by `now` (nothing from the future). */
function regime(now: number): number {
  const graded = rawRows().filter((r: any) => (r.outcome === "rugged" || r.outcome === "fine" || r.outcome === "dumped") && r.t < now - SIX_H)
    .sort((a: any, b: any) => a.t - b.t).slice(-M.regime_window);
  return graded.length >= 30 ? graded.filter((r: any) => r.outcome === "rugged").length / graded.length : 0.55;
}
/** Times our ledger had already seen this ticker before now. */
function tickerReuse(symbol: string | null | undefined): number {
  if (!symbol) return 0;
  const s = symbol.toLowerCase();
  return rawRows().filter((r: any) => r.symbol && String(r.symbol).toLowerCase() === s).length;
}

export type FreshContext = { symbol?: string | null; price_usd?: number | null; now?: number };

function v3Vector(input: SurvivalInput, ctx: FreshContext): { x: number[]; signals: Record<string, number> } {
  const f = featureMap(input);
  const now = ctx.now ?? Date.now();
  const sym = String(ctx.symbol ?? "");
  const reuse = tickerReuse(ctx.symbol);
  const h = (now / 3600000) % 24;
  const px = Number(ctx.price_usd ?? 0);
  const reg = regime(now);
  const extra: Record<string, number> = {
    log_reuse: Math.log1p(reuse), reused: reuse >= 1 ? 1 : 0,
    sym_len: sym.length, sym_long: sym.length >= 9 ? 1 : 0,
    sym_digits: /\d/.test(sym) ? 1 : 0, sym_lower: /[a-z]/.test(sym) ? 1 : 0,
    regime: reg, hour_sin: Math.sin((2 * Math.PI * h) / 24), hour_cos: Math.cos((2 * Math.PI * h) / 24),
    log_px: px > 0 ? Math.log10(px) : -12,
  };
  const all = { ...f, ...extra };
  return { x: M.keys.map((k) => all[k] ?? 0), signals: { ticker_seen_before: reuse, recent_rug_rate: Math.round(reg * 1000) / 1000 } };
}

function bandFor(raw: number): Band | null {
  const B = M.out_of_time_test.test_bands;
  return B.find((b) => raw >= b.lo && raw < b.hi) ?? (raw >= 1 ? B[B.length - 1] : null);
}

/** The fresh-launch read: the model's raw score, the calibrated probability (what actually happened
 *  out of time to tokens it scored the same), and that band's evidence. */
export function freshRugRead(input: SurvivalInput, ctx: FreshContext = {}) {
  const { x, signals } = v3Vector(input, ctx);
  const raw = boosted(x);
  const b = bandFor(raw);
  return {
    raw,
    p: b ? b.observed_rug : raw,
    band: b ? { n: b.n, rugged_pct: Math.round(b.observed_rug * 1000) / 10, survived_pct: Math.round((1 - b.observed_rug) * 1000) / 10 } : null,
    avoid: raw >= AVOID_AT,
    signals,
  };
}

/** Back-compat: calibrated probability only. */
export function freshRugP(input: SurvivalInput, ctx: FreshContext = {}): number {
  return freshRugRead(input, ctx).p;
}

export const MODEL_V2_META = {
  version: M.version,
  horizon_hours: 6,
  trained_tokens: M.trained_rows,
  base_rug_rate_pct: Math.round(M.train_base_rug_rate * 1000) / 10,
  out_of_time_test: {
    tokens: M.out_of_time_test.test_rows, auc: M.out_of_time_test.auc, previous_model_auc: M.out_of_time_test.auc_previous_model,
    avoid_band: M.out_of_time_test.avoid_band,
  },
  honest_limits: `Fit on tokens recorded within hours of launch on Base. Reliable when it says a token will rug (the >= ${AVOID_AT} band rugged ${M.out_of_time_test.avoid_band.rugged_pct}% out of time, n=${M.out_of_time_test.avoid_band.n}); it cannot certify a fresh token as safe (its lowest band still rugged ~30%), and it does not apply to established tokens.`,
};
export const AVOID_RUG_PCT = M.out_of_time_test.avoid_band.rugged_pct;

/** Old, deep, widely held, or vetted: outside the population the model was trained on. */
export function isEstablished(x: { ageDays: number | null; holders: number | null; liqUsd: number | null; trusted: boolean }): boolean {
  if (x.trusted) return true;
  // 20k+ holders is decisive on its own: of the 50 unique tokens in the ledger with that many, 4%
  // rugged, against 55.8% for the ledger overall. It also comes from GoPlus, so it still works when
  // DexScreener (age, liquidity) is rate-limiting us, which right after a restart made AERO read as
  // a "fresh launch" on 2026-11-30.
  if ((x.holders ?? 0) >= 20_000) return true;
  const old = (x.ageDays ?? 0) >= 30;
  return old && ((x.holders ?? 0) >= 5000 || (x.liqUsd ?? 0) >= 250_000);
}
