"""Adoption rule copied from the v3 order-flow study (vs its own baseline)."""
from __future__ import annotations

from tfbot import research as R
from tfbot.backtest import compute_metrics


def passes(metrics: dict, metrics_2x: dict, baseline: dict, baseline_2x: dict,
           min_pf_improvement: float = 0.05, min_trades: int = 50,
           max_drawdown_pct: float = 30.0) -> bool:
    return (
        metrics["profit_factor"] >= baseline["profit_factor"] + min_pf_improvement
        and metrics["net_return_pct"] > baseline["net_return_pct"]
        and metrics["trades"] >= min_trades
        and metrics["max_drawdown_pct"] <= max_drawdown_pct
        and metrics_2x["net_return_pct"] > baseline_2x["net_return_pct"]
    )


def chain(results) -> dict:
    trades = [t for r in results for t in r.trades]
    eq, curve = R.START_EQUITY, []
    for r in results:
        base = eq
        curve += [(t, base * e / r.start_equity) for t, e in r.equity_curve]
        eq = curve[-1][1] if curve else eq
    return compute_metrics(trades, curve, R.START_EQUITY)


def windows(start: str, end: str, step_months: int):
    cur = start
    while cur < end:
        nxt = min(R.add_months(cur, step_months), end)
        yield cur, nxt
        cur = nxt
