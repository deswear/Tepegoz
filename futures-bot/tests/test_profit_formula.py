"""Unit tests for the 3-lever profit-maximization study (Kelley, BE/Chandelier, Portfolio)."""
import math

import pytest

from tfbot.backtest import CostModel, Result, Trade, run_backtest
from tfbot.data import Bar
from tfbot.orderflow import OrderFlowDonchian, compute_flow_series
from tfbot.profit_formula import (
    combine_portfolio_results,
    kelly_fraction,
    resample_bars_and_flow,
    run_backtest_ext,
    select_best_formula,
)
from tfbot.risk import RiskLimits, SymbolFilters
from tfbot.strategy import StrategyParams

H = 3_600_000
P = StrategyParams(entry_len=10, stop_atr_mult=2.0, atr_len=5)
FILT = SymbolFilters(0.1, 0.001, 0.001, 1000, 100.0)
LIM = RiskLimits(10_000, 0.01, 1e12, 3.0, 1e12)


def _bars(closes, spread=1.0):
    out, prev = [], closes[0]
    for i, c in enumerate(closes):
        o = prev
        out.append(Bar(i * H, o, max(o, c) + spread, min(o, c) - spread, c, 100.0, i * H + H - 1))
        prev = c
    return out


def test_kelly_fraction_positive_negative_and_ruin_guard():
    # Asymmetric positive-expectancy R-multiples -> positive full Kelly
    rs = [-1.0, -1.0, 3.5, -1.0, 4.0, -1.0, 3.0, 2.5]
    k = kelly_fraction(rs, f_min=0.0025, f_max=0.05, step=0.0005)
    assert k["full_kelly"] > 0.0
    assert k["half_kelly"] == pytest.approx(k["full_kelly"] * 0.5)
    assert k["quarter_kelly"] == pytest.approx(k["full_kelly"] * 0.25)
    assert k["log_growth_at_full"] > 0.0

    # Negative expectancy -> 0.0
    neg = kelly_fraction([-1.0, -1.0, 0.5, -1.0])
    assert neg["full_kelly"] == 0.0
    assert neg["log_growth_at_full"] == 0.0

    # Ruin guard: a -30R loss forbids f >= 1/30 (~0.0333)
    ruin = kelly_fraction([-30.0] + [2.0] * 20, f_min=0.005, f_max=0.05, step=0.005)
    assert ruin["full_kelly"] < (1.0 / 30.0)


def test_run_backtest_ext_parity_and_causal_prefix_invariance():
    closes = [100.0 + (i % 3) * 0.4 for i in range(30)] + [112.0, 118.0, 125.0, 122.0, 95.0, 94.0] + [94.0] * 25
    bars_a = _bars(closes, spread=0.5)
    bars_b = _bars(closes[:37] + [200.0 if i % 2 == 0 else 50.0 for i in range(len(closes) - 37)], spread=0.5)
    fmap_a = {b.open_time: (100.0, 75.0) for b in bars_a}
    fmap_b = {b.open_time: (100.0, 75.0) for b in bars_b}

    sa = OrderFlowDonchian(P, bars_a, [], compute_flow_series(bars_a, fmap_a), trend_ema=10, min_bar_delta_ratio=0.05)
    sb = OrderFlowDonchian(P, bars_b, [], compute_flow_series(bars_b, fmap_b), trend_ema=10, min_bar_delta_ratio=0.05)

    # Exact parity with backtest.run_backtest when BE and trail are None
    base_orig = run_backtest(bars_a, [], P, CostModel(), LIM, FILT, 0, len(bars_a) * H, 10_000, strategy=sa)
    base_ext = run_backtest_ext(bars_a, [], P, CostModel(), LIM, FILT, 0, len(bars_a) * H, 10_000, strategy=sa)
    assert base_orig.trades == base_ext.trades
    assert base_orig.equity_curve == base_ext.equity_curve

    # Prefix invariance for breakeven_r and trail_atr_mult
    for kw in ({"breakeven_r": 2.0}, {"trail_atr_mult": 3.0}):
        r1 = run_backtest_ext(bars_a, [], P, CostModel(), LIM, FILT, 0, len(bars_a) * H, 10_000, strategy=sa, **kw)
        r2 = run_backtest_ext(bars_b, [], P, CostModel(), LIM, FILT, 0, len(bars_b) * H, 10_000, strategy=sb, **kw)
        e1 = [t for t in r1.trades if t.exit_time < 36 * H]
        e2 = [t for t in r2.trades if t.exit_time < 36 * H]
        assert e1 and e1 == e2


def test_resample_bars_and_flow_preserves_totals():
    bars1 = _bars([100.0 + i for i in range(8)], spread=1.0)
    fmap1 = {b.open_time: (10.0 + i, 6.0 + 0.5 * i) for i, b in enumerate(bars1)}
    bars4, fmap4 = resample_bars_and_flow(bars1, fmap1, 4)
    assert len(bars4) == 2
    assert bars4[0].open == bars1[0].open
    assert bars4[0].close == bars1[3].close
    assert bars4[0].high == max(b.high for b in bars1[:4])
    assert bars4[0].low == min(b.low for b in bars1[:4])
    assert fmap4[bars4[0].open_time][0] == pytest.approx(sum(fmap1[b.open_time][0] for b in bars1[:4]))
    assert fmap4[bars4[0].open_time][1] == pytest.approx(sum(fmap1[b.open_time][1] for b in bars1[:4]))


def test_combine_portfolio_results_and_select_best_formula():
    r1 = Result(
        trades=[Trade(1, 0, 100, 1, 90, 1000, 110, "exit", net=100.0, risk=50.0)],
        equity_curve=[(1, 5000.0), (2, 5500.0), (3, 5200.0)],
        start_equity=5000.0,
    )
    r2 = Result(
        trades=[Trade(1, 0, 100, 1, 90, 1000, 95, "stop", net=-50.0, risk=50.0)],
        equity_curve=[(1, 5000.0), (2, 4800.0), (3, 5400.0)],
        start_equity=5000.0,
    )
    pm = combine_portfolio_results([r1, r2], start_equity=10_000.0)
    assert pm["trades"] == 2
    # Curve sums: [10000, 10300, 10600] -> +6.0%, DD = 0.0%
    assert pm["net_return_pct"] == pytest.approx(6.0)
    assert pm["max_drawdown_pct"] == pytest.approx(0.0)
    assert pm["profit_factor"] == pytest.approx(2.0)

    # Safety gates must reject high-DD or negative-2x-cost formulas
    study = {
        "lever1_sizing": {"variants": {
            "too_risky": {
                "risk_per_trade_pct": 2.0, "compounding": True,
                "wf_oos": {"trades": 100, "net_return_pct": 200.0, "max_drawdown_pct": 35.0, "profit_factor": 1.6, "return_over_dd": 5.7},
                "wf_oos_2x_cost": {"net_return_pct": 80.0},
            },
            "neg_2x": {
                "risk_per_trade_pct": 1.0, "compounding": True,
                "wf_oos": {"trades": 100, "net_return_pct": 90.0, "max_drawdown_pct": 20.0, "profit_factor": 1.5, "return_over_dd": 4.5},
                "wf_oos_2x_cost": {"net_return_pct": -1.0},
            },
        }},
        "lever2_exits_and_tf": {},
        "lever3_portfolio": {"portfolios": {
            "safe_winner": {
                "symbols": ["BTCUSDT", "ETHUSDT", "SOLUSDT"],
                "risk_per_trade_pct": 1.5,
                "wf_oos": {"trades": 350, "net_return_pct": 140.0, "max_drawdown_pct": 24.0, "profit_factor": 1.55, "return_over_dd": 5.83},
                "wf_oos_2x_cost": {"net_return_pct": 60.0},
            },
        }},
    }
    best = select_best_formula(study)
    assert best["passed"] is True
    assert best["formula_name"] == "lever3_safe_winner"
    assert best["risk_per_trade_pct"] == 1.5

    # Lever 4 integration in select_best_formula: beats Lever 3 when safe, rejects >30% DD
    study["lever4_4h_kelly_portfolio"] = {"variants": {
        "btc_4h_half_kelly": {
            "symbols": ["BTCUSDT"], "risk_per_trade_pct": 2.5,
            "wf_oos": {"trades": 99, "net_return_pct": 193.65, "max_drawdown_pct": 30.19, "profit_factor": 1.568, "return_over_dd": 6.414},
            "wf_oos_2x_cost": {"net_return_pct": 140.74},
        },
        "port_4h_half_kelly": {
            "symbols": ["BTCUSDT", "ETHUSDT", "SOLUSDT"], "risk_per_trade_pct": 2.5,
            "wf_oos": {"trades": 266, "net_return_pct": 160.0, "max_drawdown_pct": 20.27, "profit_factor": 1.596, "return_over_dd": 7.89},
            "wf_oos_2x_cost": {"net_return_pct": 96.77},
        },
    }}
    best4 = select_best_formula(study)
    assert best4["passed"] is True
    assert best4["formula_name"] == "lever4_port_4h_half_kelly"
    assert best4["interval"] == "4h"
    assert best4["symbols"] == ["BTCUSDT", "ETHUSDT", "SOLUSDT"]
