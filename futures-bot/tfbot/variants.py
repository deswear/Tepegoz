"""Ideas from the 2026-12-02 research survey, tested under the SAME data, costs, sizing
and walk-forward protocol as the baseline (see RESEARCH.md).

Pre-registered before running (written into this file first):
  * Only the development + walk-forward period (2020-01 .. 2025-06) is used to judge.
    The v1 final-test window was already used once; it can NOT validate any new idea.
  * Each idea gets the same 6-point grid and the same anchored walk-forward selection.
  * Fixed idea constants (no tuning): EMA 400 h trend filter; funding block at 0.05 %/8h;
    4h bars use 6/12/24-bar channels (= 24/48/96 hours, same as the 1h grid).
  * Adoption as a CANDIDATE requires, on combined walk-forward OOS:
      PF >= baseline PF + 0.10, net return > baseline, >= 50 trades, and net > 0 at 2x costs.
    A candidate is never allowed live by this test: it needs a forward (post-freeze,
    never-seen) paper test first, because the historical holdout is used up.
"""
from __future__ import annotations

import bisect
import json
from dataclasses import asdict

from . import research as R
from .backtest import buy_and_hold, compute_metrics, run_backtest
from .data import Bar
from .strategy import DonchianStrategy, Signal, StrategyParams

EMA_LEN_HOURS = 400
FUNDING_BLOCK = 0.0005


def ema(xs, n):
    out, k, e = [], 2 / (n + 1), None
    for x in xs:
        e = x if e is None else e + k * (x - e)
        out.append(e)
    return out


class FilteredDonchian(DonchianStrategy):
    """Baseline rules + optional entry filters. Exits are unchanged."""

    def __init__(self, params, bars, funding, trend_ema=None, long_only=False, funding_block=None):
        super().__init__(params)
        self.trend = ema([b.close for b in bars], trend_ema) if trend_ema else None
        self.long_only = long_only
        self.funding_block = funding_block
        if funding_block:
            # last funding rate SETTLED at or before each bar's close (known at decision time)
            ft = [t for t, _ in funding]
            self.fund = []
            for b in bars:
                i = bisect.bisect_right(ft, b.close_time) - 1
                self.fund.append(funding[i][1] if i >= 0 else 0.0)

    def decide(self, highs, lows, closes, t, position_side, atr):
        sig = super().decide(highs, lows, closes, t, position_side, atr)
        if sig.action != "ENTER":
            return sig
        if self.long_only and sig.side < 0:
            return Signal("NONE", reason="filtered: long-only")
        if self.trend is not None and (closes[t] - self.trend[t]) * sig.side <= 0:
            return Signal("NONE", reason="filtered: against EMA trend")
        if self.funding_block and self.fund[t] * sig.side > self.funding_block:
            return Signal("NONE", reason="filtered: funding against position")
        return sig


def resample(bars: list[Bar], hours: int) -> list[Bar]:
    ms = hours * 3_600_000
    out, cur = [], []
    for b in bars:
        if cur and b.open_time // ms != cur[0].open_time // ms:
            out.append(cur)
            cur = []
        cur.append(b)
    if cur:
        out.append(cur)
    return [Bar(g[0].open_time, g[0].open, max(x.high for x in g), min(x.low for x in g), g[-1].close,
                sum(x.volume for x in g), g[-1].close_time) for g in out if len(g) == hours]


IDEAS = {
    "baseline_1h": dict(),
    "trend_filter_ema400h": dict(trend_ema=EMA_LEN_HOURS),
    "long_only": dict(long_only=True),
    "funding_filter": dict(funding_block=FUNDING_BLOCK),
    "timeframe_4h": dict(hours=4),
}


def _bt(bars, funding, p, start, end, idea, costs=R.COSTS):
    kw = {k: v for k, v in idea.items() if k != "hours"}
    if "trend_ema" in kw and idea.get("hours"):
        kw["trend_ema"] = kw["trend_ema"] // idea["hours"]
    strat = FilteredDonchian(p, bars, funding, **kw)
    return run_backtest(bars, funding, p, costs, R.RESEARCH_LIMITS, R.RESEARCH_FILTERS,
                        R.ms(start), R.ms(end), R.START_EQUITY, strategy=strat)


def _grid(idea):
    h = idea.get("hours", 1)
    return [StrategyParams(max(2, n // h), k) for n in (24, 48, 96) for k in (2.0, 3.0)]


def _select(bars, funding, start, end, idea):
    rows = []
    for p in _grid(idea):
        m = _bt(bars, funding, p, start, end, idea).metrics()
        rows.append((R.score(m), p))
    return max(rows, key=lambda r: r[0])[1]


def _chain(results):
    trades = [t for r in results for t in r.trades]
    eq, curve = R.START_EQUITY, []
    for r in results:
        base = eq
        curve += [(t, base * e / r.start_equity) for t, e in r.equity_curve]
        eq = curve[-1][1]
    return compute_metrics(trades, curve, R.START_EQUITY)


def walk_forward(bars, funding, idea):
    dev_s, _ = R.SPLITS["development"]
    wf_s, wf_e = R.SPLITS["walk_forward"]
    oos, oos2, picks, cur = [], [], [], wf_s
    while cur < wf_e:
        nxt = min(R.add_months(cur, R.WF_STEP_MONTHS), wf_e)
        p = _select(bars, funding, dev_s, cur, idea)
        picks.append(asdict(p))
        oos.append(_bt(bars, funding, p, cur, nxt, idea))
        oos2.append(_bt(bars, funding, p, cur, nxt, idea, R.COSTS.scaled(2.0)))
        cur = nxt
    return _chain(oos), _chain(oos2), picks


def run(cache_dir: str, out_path: str) -> dict:
    bars1, funding, _ = R.load(cache_dir)
    bars4 = resample(bars1, 4)
    out = {"protocol": __doc__, "results": {}}
    for name, idea in IDEAS.items():
        bars = bars4 if idea.get("hours") == 4 else bars1
        m, m2, picks = walk_forward(bars, funding, idea)
        out["results"][name] = {"wf_oos": m, "wf_oos_2x_cost": m2, "params_per_window": picks}
    wf_s, wf_e = R.SPLITS["walk_forward"]
    out["buy_and_hold_wf"] = buy_and_hold(bars1, funding, R.COSTS, R.ms(wf_s), R.ms(wf_e), R.START_EQUITY)
    base = out["results"]["baseline_1h"]["wf_oos"]
    for name, r in out["results"].items():
        m, m2 = r["wf_oos"], r["wf_oos_2x_cost"]
        r["candidate"] = (name != "baseline_1h" and m["profit_factor"] >= base["profit_factor"] + 0.10
                          and m["net_return_pct"] > base["net_return_pct"] and m["trades"] >= 50
                          and m2["net_return_pct"] > 0)
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(out, fh, indent=2)
    return out


# ---- candidate v2: frozen now, validated only on FUTURE data -------------------------
CANDIDATE = "trend_filter_ema400h"
FORWARD_MIN_MONTHS = 6
CAND_FILES = ("strategy.py", "risk.py", "backtest.py", "variants.py")


def cand_hash() -> str:
    import hashlib
    import os
    h = hashlib.sha256()
    for f in CAND_FILES:
        with open(os.path.join(os.path.dirname(__file__), f), "rb") as fh:
            h.update(fh.read().replace(b"\r\n", b"\n"))
    return h.hexdigest()


def candidate_freeze(cache_dir: str, out_dir: str, forward_start: str = "2026-12-01") -> dict:
    import datetime as dt
    import os
    path = os.path.join(out_dir, "candidate_v2.json")
    if os.path.exists(path):
        raise SystemExit(f"{path} exists; the candidate is already frozen.")
    bars, funding, _ = R.load(cache_dir)
    idea = IDEAS[CANDIDATE]
    p = _select(bars, funding, R.SPLITS["development"][0], forward_start, idea)
    doc = {"frozen_at_utc": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
           "idea": CANDIDATE, "trend_ema": EMA_LEN_HOURS, "params": asdict(p),
           "symbol": R.SYMBOL, "interval": R.INTERVAL, "selected_on": [R.SPLITS["development"][0], forward_start],
           "forward_start": forward_start, "forward_min_months": FORWARD_MIN_MONTHS,
           "criteria": {k: v for k, v in R.CRITERIA.items() if k.startswith("final")},
           "code_sha256": cand_hash(), "costs": asdict(R.COSTS)}
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, indent=2)
    return doc


def forward_eval(cache_dir: str, out_dir: str, data_end: str) -> dict:
    """Single-use evaluation on data the candidate has never seen (after forward_start)."""
    import os
    cpath = os.path.join(out_dir, "candidate_v2.json")
    rpath = os.path.join(out_dir, "candidate_v2_forward.json")
    c = json.load(open(cpath, encoding="utf-8"))
    if os.path.exists(rpath):
        raise SystemExit("forward evaluation already done (single use).")
    if c["code_sha256"] != cand_hash():
        raise SystemExit("candidate code changed after freezing; forward evaluation refused.")
    end = R.add_months(c["forward_start"], c["forward_min_months"])
    if data_end < end:
        raise SystemExit(f"not enough forward data: need data through {end}, have {data_end}.")
    from . import data
    data.download(R.SYMBOL, R.INTERVAL, R.DATA_START, data_end[:7], cache_dir)
    bars = data.load_bars(R.SYMBOL, R.INTERVAL, R.DATA_START, data_end[:7], cache_dir)
    funding = data.load_funding(R.SYMBOL, R.DATA_START, data_end[:7], cache_dir)
    p = StrategyParams(**c["params"])
    idea = IDEAS[CANDIDATE]
    m = _bt(bars, funding, p, c["forward_start"], data_end, idea).metrics()
    m2 = _bt(bars, funding, p, c["forward_start"], data_end, idea, R.COSTS.scaled(2.0)).metrics()
    k = c["criteria"]
    checks = {"trades": m["trades"] >= k["final_min_trades"], "pf": m["profit_factor"] >= k["final_min_profit_factor"],
              "net": m["net_return_pct"] > 0, "expectancy": m["expectancy_per_trade"] > 0,
              "dd": m["max_drawdown_pct"] <= k["final_max_drawdown_pct"], "net_2x_cost": m2["net_return_pct"] > 0}
    rep = {"metrics": m, "metrics_2x_cost": m2, "checks": checks, "passed": all(checks.values()),
           "code_sha256": c["code_sha256"], "window": [c["forward_start"], data_end]}
    with open(rpath, "w", encoding="utf-8") as fh:
        json.dump(rep, fh, indent=2)
    return rep


def candidate_gate(out_dir: str, symbol: str, interval: str):
    import os
    try:
        c = json.load(open(os.path.join(out_dir, "candidate_v2.json"), encoding="utf-8"))
    except FileNotFoundError:
        return False, ["candidate_v2.json missing"], None
    reasons = []
    if c["code_sha256"] != cand_hash():
        reasons.append("candidate code differs from the frozen version")
    if (c["symbol"], c["interval"]) != (symbol, interval):
        reasons.append("symbol/interval differ from the candidate")
    try:
        rep = json.load(open(os.path.join(out_dir, "candidate_v2_forward.json"), encoding="utf-8"))
        if not rep["passed"]:
            reasons.append("forward test failed: " + ", ".join(k for k, v in rep["checks"].items() if not v))
    except FileNotFoundError:
        reasons.append(f"forward test not done yet (needs {c['forward_min_months']} months of data after "
                       f"{c['forward_start']}; run paper mode meanwhile)")
    return not reasons, reasons, c
