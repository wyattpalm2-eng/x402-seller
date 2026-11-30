/**
 * The rug read, rebuilt on an honest test (2026-11-30).
 *
 * What scripts/evaluate_rug.py found, one row per token, trained on older tokens and tested on the
 * newest 1,006 it never saw:
 *   - the previous model scored AUC 0.624 out of time (it had advertised 0.954, measured on row
 *     splits where copies of the same token sat in both train and test), and its "safe" band
 *     (p_rug < 0.15) actually rugged 43.6% of the time against a 55.8% base rate
 *   - a refit on all 3,353 tokens scores 0.641; nothing we tried does much better with the
 *     features we record, so the honest claim is narrow
 *   - but its confident band is real: tokens it put at p >= 0.7 actually rugged 93.9% (n=148)
 *
 * So for FRESH launches the read is now: "avoid" when the model is confident (that band), and
 * otherwise "caution" with the measured base rate, never "safe". For ESTABLISHED tokens (old,
 * deep, widely held, or on a vetted list) the model does not apply at all: it was fit only on
 * tokens recorded within hours of launch, so a 99.99% "survives" for PEPE was an extrapolation,
 * not a measurement. Those are judged on the contract facts that matter (sell simulation, taxes).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { featureMap, type SurvivalInput } from "./survival.js";

type Band = { lo: number; hi: number; n: number; observed_rug: number };
type ModelV2 = {
  version: string; keys: string[]; mu: number[]; sd: number[]; coef: number[]; intercept: number;
  calibration: { lo: number; hi: number; observed_rug: number }[];
  train_base_rug_rate: number; trained_rows: number;
  out_of_time_test: { test_rows: number; auc_refit: number; auc_previous_model: number; test_calibration: Band[] };
};

const M: ModelV2 = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "survival_model_v2.json"), "utf8"));
export const AVOID_AT = 0.7; // the calibrated band that actually rugged ~94% out of time

/** Calibrated probability of a rug within 6h for a FRESH launch. */
export function freshRugP(input: SurvivalInput): number {
  const f = featureMap(input);
  let z = M.intercept;
  M.keys.forEach((k, i) => { z += ((f[k] - M.mu[i]) / (M.sd[i] || 1)) * M.coef[i]; });
  const raw = 1 / (1 + Math.exp(-z));
  const row = M.calibration.find((c) => raw >= c.lo && raw < c.hi) ?? M.calibration[M.calibration.length - 1];
  return row.observed_rug;
}

/** What actually happened, on the out-of-time test, to tokens given about this probability. */
export function observedFor(p: number) {
  const b = M.out_of_time_test.test_calibration.find((x) => p >= x.lo && p < x.hi) ?? M.out_of_time_test.test_calibration.find((x) => p >= x.lo && x.hi >= 1);
  return b ? { n: b.n, rugged_pct: Math.round(b.observed_rug * 1000) / 10, survived_pct: Math.round((1 - b.observed_rug) * 1000) / 10 } : null;
}

export const MODEL_V2_META = {
  version: M.version,
  horizon_hours: 6,
  trained_tokens: M.trained_rows,
  base_rug_rate_pct: Math.round(M.train_base_rug_rate * 1000) / 10,
  out_of_time_test: { tokens: M.out_of_time_test.test_rows, auc: M.out_of_time_test.auc_refit, previous_model_auc: M.out_of_time_test.auc_previous_model },
  honest_limits: "Fit on tokens recorded within hours of launch on Base. Reliable when it says a token will rug (the >= 0.7 band rugged ~94% out of time); it cannot certify a fresh token as safe, and it does not apply to established tokens.",
};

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
