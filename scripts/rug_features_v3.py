#!/usr/bin/env python3
"""
rug_features_v3.py: does adding scoring-time signals beat the shipped rug model on unseen tokens?

    python3 scripts/rug_features_v3.py            # compare, write nothing
    python3 scripts/rug_features_v3.py --write    # write data/survival_model_v3.json (boosted trees)

Same honest protocol as evaluate_rug.py: one row per token (its first recording), time split,
train on the oldest 55%, calibrate on the next 15%, test on the newest 30%. Every new feature is
something the server knows at the moment it scores a token:

  reuse         how many earlier calls in our ledger used the same ticker (relaunch under a name)
  sym_*         ticker shape: length, digits, lower case, length 9+ (spam batches)
  regime        rug rate of tokens graded in the last 300 outcomes known BEFORE this call
                (only rows whose 6h window had closed by then, so nothing from the future)
  hour          UTC hour (cyclical), launch timing
  log_px        log10 price at scoring, a proxy for supply design
"""
import argparse, json, math, os, sys
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import roc_auc_score, brier_score_loss

HERE = os.path.dirname(os.path.abspath(__file__)); ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from retrain import featurize, KEYS

SIX_H = 6 * 3600 * 1000
NEW_KEYS = ["log_reuse", "reused", "sym_len", "sym_long", "sym_digits", "sym_lower", "regime", "hour_sin", "hour_cos", "log_px"]


def load():
    rows = [json.loads(l) for l in open(os.path.join(ROOT, "data", "track_record.jsonl")) if l.strip()]
    graded = sorted([r for r in rows if r.get("outcome") in ("rugged", "fine", "dumped") and r.get("feat")], key=lambda r: r["t"])
    seen, out = set(), []
    for r in graded:
        k = (r.get("chain"), str(r.get("address", "")).lower())
        if k in seen:
            continue
        seen.add(k); out.append(r)
    return out, graded


def regime_series(uniq, graded, window=300):
    """Rug rate of the last `window` graded outcomes whose 6h window closed before each row's call."""
    ts = np.array([r["t"] for r in graded]); ys = np.array([1.0 if r["outcome"] == "rugged" else 0.0 for r in graded])
    cs = np.concatenate([[0], np.cumsum(ys)])
    out = []
    for r in uniq:
        j = int(np.searchsorted(ts, r["t"] - SIX_H, side="left"))  # rows with t < now-6h are graded by now
        i = max(0, j - window)
        out.append((cs[j] - cs[i]) / (j - i) if j - i >= 30 else 0.55)
    return out


def extra(r, regime):
    sym = str(r.get("symbol") or "")
    reuse = float(r.get("reuse") or 0)
    h = (r["t"] / 3600000) % 24
    px = float(r.get("px0") or 0)
    return [
        math.log1p(reuse), 1.0 if reuse >= 1 else 0.0,
        float(len(sym)), 1.0 if len(sym) >= 9 else 0.0,
        1.0 if any(c.isdigit() for c in sym) else 0.0, 1.0 if any(c.islower() for c in sym) else 0.0,
        regime, math.sin(2 * math.pi * h / 24), math.cos(2 * math.pi * h / 24),
        math.log10(px) if px > 0 else -12.0,
    ]


def bands(p, y, edges=(0, .15, .3, .5, .7, .85, 1.0001)):
    out = []
    for lo, hi in zip(edges[:-1], edges[1:]):
        m = (p >= lo) & (p < hi)
        if m.sum():
            out.append({"lo": lo, "hi": min(hi, 1.0), "n": int(m.sum()), "observed_rug": round(float(y[m].mean()), 3)})
    return out


def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--write", action="store_true"); a = ap.parse_args()
    uniq, graded = load()
    reg = regime_series(uniq, graded)
    y = np.array([1 if r["outcome"] == "rugged" else 0 for r in uniq])
    X0 = np.array([featurize(r) for r in uniq], float)
    X1 = np.hstack([X0, np.array([extra(r, g) for r, g in zip(uniq, reg)], float)])
    n = len(uniq); cal = int(n * .55); cut = int(n * .70)
    print(f"{n} unique tokens, base rug rate {y.mean():.1%}; test = newest {n - cut}")

    def lr_fit(X, tr):
        mu, sd = X[tr].mean(0), X[tr].std(0); sd[sd == 0] = 1
        m = LogisticRegression(C=0.2, max_iter=5000).fit((X[tr] - mu) / sd, y[tr])
        return lambda Z: m.predict_proba((Z - mu) / sd)[:, 1], (m, mu, sd)

    tr = slice(0, cal); te = slice(cut, n); ca = slice(cal, cut)
    results = {}
    for name, X in (("current features", X0), ("+ new signals", X1)):
        f, _ = lr_fit(X, tr); results[f"logistic, {name}"] = (f(X[te]), f)
        gb = HistGradientBoostingClassifier(max_depth=3, learning_rate=0.05, max_iter=300, l2_regularization=1.0, random_state=0).fit(X[tr], y[tr])
        results[f"boosted, {name}"] = (gb.predict_proba(X[te])[:, 1], None)
    for k, (p, _) in results.items():
        print(f"  {k:32} test AUC {roc_auc_score(y[te], p):.3f}  Brier {brier_score_loss(y[te], p):.3f}")

    # Ablation: which new signal carries the gain?
    base_auc = roc_auc_score(y[te], results["logistic, + new signals"][0])
    print("\n  drop one new signal (logistic):")
    for i, k in enumerate(NEW_KEYS):
        keep = [j for j in range(X1.shape[1]) if j != X0.shape[1] + i]
        f, _ = lr_fit(X1[:, keep], tr)
        print(f"    without {k:11} AUC {roc_auc_score(y[te], f(X1[te][:, keep])):.3f}  (all: {base_auc:.3f})")

    p_new = results["logistic, + new signals"][0]; p_old = results["logistic, current features"][0]
    for name, p in (("current", p_old), ("new", p_new)):
        print(f"\n  {name} model on TEST, stated risk vs what happened:")
        for b in bands(p, y[te]):
            print(f"    says {b['lo']:.2f}-{b['hi']:.2f}  n={b['n']:4}  rugged {b['observed_rug']:.1%}")
    for thr in (0.7, 0.8):
        for name, p in (("current", p_old), ("new", p_new)):
            m = p >= thr
            print(f"  p>={thr} {name:8}: flags {m.sum():4} of {n - cut} ({m.mean():.0%}), {y[te][m].mean():.1%} rugged; catches {y[te][m].sum() / y[te].sum():.0%} of all rugs")

    if a.write:
        # Shipped model: boosted trees (the clear winner out of time), refit on ALL tokens for the
        # model itself; every number we publish comes from the held-out test above.
        gb_test = HistGradientBoostingClassifier(max_depth=3, learning_rate=0.05, max_iter=300, l2_regularization=1.0, random_state=0).fit(X1[tr], y[tr])
        pt = gb_test.predict_proba(X1[te])[:, 1]
        gb = HistGradientBoostingClassifier(max_depth=3, learning_rate=0.05, max_iter=300, l2_regularization=1.0, random_state=0).fit(X1, y)
        trees = []
        for (pred,) in gb._predictors:
            nd = pred.nodes
            trees.append({
                "f": nd["feature_idx"].astype(int).tolist(), "t": nd["num_threshold"].astype(float).tolist(),
                "l": nd["left"].astype(int).tolist(), "r": nd["right"].astype(int).tolist(),
                "leaf": nd["is_leaf"].astype(int).tolist(), "v": nd["value"].astype(float).tolist(),
            })
        avoid = pt >= 0.7
        samples = [{"x": X1[i].tolist(), "p": float(gb.predict_proba(X1[i:i + 1])[0, 1])} for i in range(0, n, max(1, n // 50))]
        out = {
            "version": "survival-v3-2026-12-01", "kind": "boosted_trees", "keys": KEYS + NEW_KEYS,
            "baseline": float(np.ravel(gb._baseline_prediction)[0]), "trees": trees,
            "trained_rows": n, "trained_through_ms": int(uniq[-1]["t"]), "train_base_rug_rate": float(y.mean()),
            "regime_window": 300,
            "out_of_time_test": {
                "method": "one row per token; trained on the oldest 55%, tested on the newest 30% (never seen in training)",
                "test_rows": n - cut,
                "auc": round(float(roc_auc_score(y[te], pt)), 3), "auc_previous_model": round(float(roc_auc_score(y[te], p_old)), 3),
                "test_bands": bands(pt, y[te]),
                "avoid_band": {"threshold": 0.7, "n": int(avoid.sum()), "rugged_pct": round(float(y[te][avoid].mean()) * 100, 1),
                               "share_of_rugs_caught_pct": round(float(y[te][avoid].sum() / y[te].sum()) * 100, 1)},
            },
            "check_samples": samples,
        }
        json.dump(out, open(os.path.join(ROOT, "data", "survival_model_v3.json"), "w"))
        print(f"\nwrote data/survival_model_v3.json: {len(trees)} trees, test AUC {out['out_of_time_test']['auc']}, avoid band {out['out_of_time_test']['avoid_band']}")

if __name__ == "__main__":
    main()
