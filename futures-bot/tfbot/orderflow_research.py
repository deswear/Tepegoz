"""Pre-registered order-flow walk-forward experiment (v3) on top of v2 (EMA-400h).

Pre-registered before running:
  * Only development + walk-forward (2020-01 .. 2025-07) are used to judge.
    The v1 final-test holdout (2025-07 .. 2026-12) is never touched for selection.
  * Same 6-point grid (N in {24, 48, 96}, k in {2.0, 3.0}), same costs, same
    risk limits, and same anchored walk-forward selection as variants.py.
  * Fixed pre-registered order-flow filter variants on top of EMA-400h:
      - v2_baseline:         no order-flow filter (regression anchor vs variants_wf)
      - v2_bar_delta:        min_bar_delta_ratio = 0.0
      - v2_cvd24_slope:      require_cvd_24h = True
      - v2_delta_and_cvd24:  min_bar_delta_ratio = 0.0, require_cvd_24h = True
      - v2_strong_delta_05:  min_bar_delta_ratio = 0.05
  * Adoption as candidate_v3 requires on combined walk-forward OOS vs v2_baseline:
      PF >= v2 PF + 0.05, net_return_pct > v2 net, trades >= 50,
      max_drawdown_pct <= 30.0, and 2x-cost net_return_pct > v2 2x-cost net.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
from dataclasses import asdict
from typing import Optional

from . import research as R
from .backtest import buy_and_hold, compute_metrics, run_backtest
from .orderflow import OrderFlowDonchian, compute_flow_series, load_kline_flow
from .strategy import StrategyParams
from .variants import EMA_LEN_HOURS

ORDERFLOW_IDEAS: dict[str, dict] = {
    "v2_baseline": {},
    "v2_bar_delta": {"min_bar_delta_ratio": 0.0},
    "v2_cvd24_slope": {"require_cvd_24h": True},
    "v2_delta_and_cvd24": {"min_bar_delta_ratio": 0.0, "require_cvd_24h": True},
    "v2_strong_delta_05": {"min_bar_delta_ratio": 0.05},
}

V3_FILES = (
    "strategy.py",
    "risk.py",
    "backtest.py",
    "variants.py",
    "orderflow.py",
    "orderflow_research.py",
)
FORWARD_MIN_MONTHS = 6


def v3_hash() -> str:
    h = hashlib.sha256()
    here = os.path.dirname(__file__)
    for f in V3_FILES:
        with open(os.path.join(here, f), "rb") as fh:
            h.update(fh.read().replace(b"\r\n", b"\n"))
    return h.hexdigest()


def _bt(bars, funding, flow, p: StrategyParams, start: str, end: str,
        cfg: dict, costs=R.COSTS):
    strat = OrderFlowDonchian(p, bars, funding, flow, trend_ema=EMA_LEN_HOURS, **cfg)
    return run_backtest(bars, funding, p, costs, R.RESEARCH_LIMITS, R.RESEARCH_FILTERS,
                        R.ms(start), R.ms(end), R.START_EQUITY, strategy=strat)


def _select(bars, funding, flow, start: str, end: str, cfg: dict) -> StrategyParams:
    rows = []
    for p in R.GRID:
        m = _bt(bars, funding, flow, p, start, end, cfg).metrics()
        rows.append((R.score(m), p))
    return max(rows, key=lambda r: r[0])[1]


def _chain(results) -> dict:
    trades = [t for r in results for t in r.trades]
    eq, curve = R.START_EQUITY, []
    for r in results:
        base = eq
        curve += [(t, base * e / r.start_equity) for t, e in r.equity_curve]
        eq = curve[-1][1]
    return compute_metrics(trades, curve, R.START_EQUITY)


def walk_forward(bars, funding, flow, cfg: dict):
    dev_s, _ = R.SPLITS["development"]
    wf_s, wf_e = R.SPLITS["walk_forward"]
    oos, oos2, picks, cur = [], [], [], wf_s
    while cur < wf_e:
        nxt = min(R.add_months(cur, R.WF_STEP_MONTHS), wf_e)
        p = _select(bars, funding, flow, dev_s, cur, cfg)
        picks.append(asdict(p))
        oos.append(_bt(bars, funding, flow, p, cur, nxt, cfg))
        oos2.append(_bt(bars, funding, flow, p, cur, nxt, cfg, R.COSTS.scaled(2.0)))
        cur = nxt
    return _chain(oos), _chain(oos2), picks


def run(cache_dir: str, out_path: str) -> dict:
    bars, funding, _ = R.load(cache_dir)
    flow_map = load_kline_flow(R.SYMBOL, R.INTERVAL, R.DATA_START, R.DATA_END, cache_dir)
    flow = compute_flow_series(bars, flow_map)
    covered = sum(1 for d in flow.bar_delta if d is not None)

    out = {
        "protocol": __doc__,
        "coverage": {"bars": len(bars), "flow_bars": len(flow_map), "aligned_bars": covered},
        "results": {},
    }
    for name, cfg in ORDERFLOW_IDEAS.items():
        m, m2, picks = walk_forward(bars, funding, flow, cfg)
        out["results"][name] = {
            "orderflow_cfg": cfg,
            "wf_oos": m,
            "wf_oos_2x_cost": m2,
            "params_per_window": picks,
        }
    wf_s, wf_e = R.SPLITS["walk_forward"]
    out["buy_and_hold_wf"] = buy_and_hold(bars, funding, R.COSTS, R.ms(wf_s), R.ms(wf_e), R.START_EQUITY)

    base = out["results"]["v2_baseline"]["wf_oos"]
    base2 = out["results"]["v2_baseline"]["wf_oos_2x_cost"]
    for name, r in out["results"].items():
        m, m2 = r["wf_oos"], r["wf_oos_2x_cost"]
        r["candidate"] = (
            name != "v2_baseline"
            and m["profit_factor"] >= base["profit_factor"] + 0.05
            and m["net_return_pct"] > base["net_return_pct"]
            and m["trades"] >= 50
            and m["max_drawdown_pct"] <= 30.0
            and m2["net_return_pct"] > base2["net_return_pct"]
        )
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(out, fh, indent=2)
    return out


def freeze_v3(cache_dir: str, out_dir: str, idea_name: Optional[str] = None,
              forward_start: str = "2026-12-01") -> dict:
    path = os.path.join(out_dir, "candidate_v3.json")
    if os.path.exists(path):
        raise SystemExit(f"{path} exists; the v3 candidate is already frozen.")
    wf_path = os.path.join(out_dir, "orderflow_wf.json")
    if not os.path.exists(wf_path):
        wf = run(cache_dir, wf_path)
    else:
        with open(wf_path, encoding="utf-8") as fh:
            wf = json.load(fh)
    if idea_name is None:
        passing = [(name, r) for name, r in wf["results"].items() if r.get("candidate")]
        if not passing:
            raise SystemExit("no order-flow variant passed the candidate criteria; refusing to freeze candidate_v3.")
        idea_name, _ = max(passing, key=lambda kv: kv[1]["wf_oos"]["profit_factor"])
    elif idea_name not in ORDERFLOW_IDEAS:
        raise SystemExit(f"unknown order-flow idea: {idea_name}")
    elif not wf["results"][idea_name].get("candidate"):
        raise SystemExit(f"idea {idea_name} did not pass the candidate criteria; refusing to freeze.")

    cfg = ORDERFLOW_IDEAS[idea_name]
    bars, funding, _ = R.load(cache_dir)
    flow_map = load_kline_flow(R.SYMBOL, R.INTERVAL, R.DATA_START, R.DATA_END, cache_dir)
    flow = compute_flow_series(bars, flow_map)
    p = _select(bars, funding, flow, R.SPLITS["development"][0], forward_start, cfg)
    doc = {
        "frozen_at_utc": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "idea": idea_name,
        "trend_ema": EMA_LEN_HOURS,
        "orderflow_cfg": cfg,
        "params": asdict(p),
        "symbol": R.SYMBOL,
        "interval": R.INTERVAL,
        "selected_on": [R.SPLITS["development"][0], forward_start],
        "forward_start": forward_start,
        "forward_min_months": FORWARD_MIN_MONTHS,
        "criteria": {k: v for k, v in R.CRITERIA.items() if k.startswith("final")},
        "code_sha256": v3_hash(),
        "costs": asdict(R.COSTS),
    }
    os.makedirs(out_dir, exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, indent=2)
    return doc


def candidate_v3_gate(out_dir: str, symbol: str, interval: str):
    try:
        with open(os.path.join(out_dir, "candidate_v3.json"), encoding="utf-8") as fh:
            c = json.load(fh)
    except FileNotFoundError:
        return False, ["candidate_v3.json missing"], None
    reasons = []
    if c["code_sha256"] != v3_hash():
        reasons.append("candidate_v3 code differs from the frozen version")
    if (c["symbol"], c["interval"]) != (symbol, interval):
        reasons.append("symbol/interval differ from the candidate")
    try:
        with open(os.path.join(out_dir, "candidate_v3_forward.json"), encoding="utf-8") as fh:
            rep = json.load(fh)
        if not rep["passed"]:
            reasons.append("forward test failed: " + ", ".join(k for k, v in rep["checks"].items() if not v))
    except FileNotFoundError:
        reasons.append(f"forward test not done yet (needs {c['forward_min_months']} months of data after "
                       f"{c['forward_start']}; run paper mode meanwhile)")
    return not reasons, reasons, c
