#!/usr/bin/env python3
"""
evaluate_rug.py: an honest out-of-time test of the rug scorer, and a refit that has to beat it.

    python3 scripts/evaluate_rug.py            # compare models, write nothing
    python3 scripts/evaluate_rug.py --write    # also write data/survival_model.json + calibration

Why this exists (2026-11-30): the shipped survival model advertised a walk-forward AUC of 0.954,
but scored on the 2,614 rows graded AFTER it was trained it reaches 0.708, falling to 0.656 over
the last 60 days, and its "safe" band (p_rug < 0.1) actually rugged 27.5% of the time. The ledger
records the same token more than once, so a split by row lets copies of a token sit on both sides
and the test grades the model on answers it has already seen. This script:

  - keeps ONE row per token (its first recording), so no token is in train and test
  - splits by TIME: train on the oldest 70%, test on the newest 30%, which is how it is used
  - compares the shipped model, a refit logistic model and a gradient-boosted model on that test
  - calibrates probabilities on a held-out slice so "20%" means about 20% actually rugged
"""
import argparse, json, math, os, sys
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import roc_auc_score, brier_score_loss

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from retrain import featurize, KEYS  # same features the shipped model uses

def load_rows():
    rows = [json.loads(l) for l in open(os.path.join(ROOT, "data", "track_record.jsonl")) if l.strip()]
    rows = [r for r in rows if r.get("outcome") in ("rugged", "fine", "dumped") and r.get("feat")]
    rows.sort(key=lambda r: r["t"])
    seen, out = set(), []
    for r in rows:  # first recording of each token only
        k = (r.get("chain"), str(r.get("address", "")).lower())
        if k in seen:
            continue
        seen.add(k); out.append(r)
    return out

def X_of(rows):
    return np.array([featurize(r) for r in rows], dtype=float)

def shipped_p(rows):
    m = json.load(open(os.path.join(ROOT, "data", "survival_model.json")))
    X = X_of(rows)
    mu, sd = np.array(m["mu"]), np.array(m["sd"])
    z = ((X - mu) / np.where(sd == 0, 1, sd)) @ np.array(m["coef"]) + m["intercept"]
    return 1 / (1 + np.exp(-z))

def bands(p, y, edges=(0, .15, .3, .5, .7, 1.0001)):
    out = []
    for lo, hi in zip(edges[:-1], edges[1:]):
        m = (p >= lo) & (p < hi)
        if m.sum():
            out.append({"lo": lo, "hi": min(hi, 1.0), "n": int(m.sum()), "observed_rug": round(float(y[m].mean()), 3)})
    return out

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--write", action="store_true"); a = ap.parse_args()
    rows = load_rows()
    y = np.array([1 if r["outcome"] == "rugged" else 0 for r in rows])
    n = len(rows); cut = int(n * 0.7); cal = int(n * 0.55)
    print(f"{n} unique tokens (first recording each), base rug rate {y.mean():.1%}")
    print(f"train: tokens 0..{cal} | calibrate: {cal}..{cut} | TEST (newest 30%): {cut}..{n}")
    Xtr, ytr = X_of(rows[:cal]), y[:cal]
    Xcal, ycal = X_of(rows[cal:cut]), y[cal:cut]
    Xte, yte = X_of(rows[cut:]), y[cut:]

    res = {}
    p_ship = shipped_p(rows[cut:]); res["shipped model"] = p_ship
    mu, sd = Xtr.mean(0), Xtr.std(0); sd[sd == 0] = 1
    lr = LogisticRegression(C=0.2, max_iter=5000).fit((Xtr - mu) / sd, ytr)
    res["refit logistic"] = lr.predict_proba((Xte - mu) / sd)[:, 1]
    gb = HistGradientBoostingClassifier(max_depth=3, learning_rate=0.05, max_iter=300, l2_regularization=1.0, random_state=0).fit(Xtr, ytr)
    res["gradient boosted"] = gb.predict_proba(Xte)[:, 1]
    for k, p in res.items():
        print(f"  {k:18} test AUC {roc_auc_score(yte, p):.3f}  Brier {brier_score_loss(yte, p):.3f}")

    # Calibrate the logistic model (shippable as arithmetic) on the held-out slice: bin -> observed.
    pcal = lr.predict_proba((Xcal - mu) / sd)[:, 1]
    edges = np.quantile(pcal, [0, .2, .4, .6, .8, 1.0]); edges[0], edges[-1] = 0, 1.0001
    table = [{"lo": float(lo), "hi": float(hi), "observed_rug": float(ycal[(pcal >= lo) & (pcal < hi)].mean())} for lo, hi in zip(edges[:-1], edges[1:])]
    def calibrated(p):
        return np.array([next(t["observed_rug"] for t in table if t["lo"] <= x < t["hi"] or (x >= 1 and t["hi"] >= 1)) for x in p])
    pc = calibrated(res["refit logistic"])
    print(f"  refit logistic, calibrated: test AUC {roc_auc_score(yte, pc):.3f}  Brier {brier_score_loss(yte, pc):.3f}")
    print("\n  calibration on TEST (does the stated risk match what happened?):")
    for name, p in (("shipped model", p_ship), ("refit + calibrated", pc)):
        print(f"   {name}:")
        for b in bands(p, yte):
            print(f"     says {b['lo']:.2f}-{b['hi']:.2f}  n={b['n']:4}  actually rugged {b['observed_rug']:.1%}")

    if a.write:
        # Refit on everything up to the test boundary is the honest choice for the shipped numbers;
        # refit on ALL rows for the model itself (more data), keep the test metrics as measured above.
        Xall, yall = X_of(rows), y
        mu2, sd2 = Xall.mean(0), Xall.std(0); sd2[sd2 == 0] = 1
        lr2 = LogisticRegression(C=0.2, max_iter=5000).fit((Xall - mu2) / sd2, yall)
        out = {
            "version": "survival-2026-11-30",
            "keys": KEYS, "mu": mu2.tolist(), "sd": sd2.tolist(), "coef": lr2.coef_[0].tolist(), "intercept": float(lr2.intercept_[0]),
            "C": 0.2, "trained_rows": int(n), "trained_through_ms": int(rows[-1]["t"]),
            "train_base_rug_rate": float(yall.mean()),
            "calibration": table,
            "out_of_time_test": {
                "method": "one row per token; trained on the oldest 55%, calibrated on the next 15%, tested on the newest 30%",
                "test_rows": int(len(yte)), "auc_refit": round(float(roc_auc_score(yte, res["refit logistic"])), 3),
                "auc_previous_model": round(float(roc_auc_score(yte, p_ship)), 3),
                "test_calibration": bands(pc, yte),
            },
        }
        json.dump(out, open(os.path.join(ROOT, "data", "survival_model_v2.json"), "w"), indent=1)
        print("\nwrote data/survival_model_v2.json")

if __name__ == "__main__":
    main()
