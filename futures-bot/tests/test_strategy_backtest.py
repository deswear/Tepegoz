import math
import random

import pytest

from tfbot.backtest import CostModel, run_backtest, buy_and_hold
from tfbot.data import Bar
from tfbot.risk import RiskLimits, SymbolFilters, size_position, floor_step, daily_pnl
from tfbot.strategy import DonchianStrategy, StrategyParams

H = 3_600_000
FILT = SymbolFilters(0.1, 0.001, 0.001, 1000, 100.0)
LIM = RiskLimits(10_000, 0.01, 1e12, 3, 1e12)
P = StrategyParams(entry_len=10, stop_atr_mult=2.0, atr_len=5)


def mk(prices, spread=1.0):
    out, prev = [], prices[0]
    for i, c in enumerate(prices):
        o = prev
        out.append(Bar(i * H, o, max(o, c) + spread, min(o, c) - spread, c, 1.0, i * H + H - 1))
        prev = c
    return out


def walk(n, seed=1):
    rnd = random.Random(seed)
    p, xs = 100.0, []
    for _ in range(n):
        p *= math.exp(rnd.gauss(0.0005, 0.01))
        xs.append(p)
    return xs


def test_no_lookahead_decisions_ignore_future_bars():
    bars = mk(walk(400))
    s = DonchianStrategy(P)
    H_ = [b.high for b in bars]; L_ = [b.low for b in bars]; C_ = [b.close for b in bars]
    atr = s.precompute(H_, L_, C_)
    for t in range(20, 300, 7):
        base = s.decide(H_, L_, C_, t, 0, atr[t])
        # destroy everything after t
        H2 = H_[:t + 1] + [1e9] * (len(H_) - t - 1)
        L2 = L_[:t + 1] + [-1e9] * (len(L_) - t - 1)
        C2 = C_[:t + 1] + [5e8] * (len(C_) - t - 1)
        atr2 = s.precompute(H2, L2, C2)
        assert atr2[t] == atr[t]
        assert s.decide(H2, L2, C2, t, 0, atr2[t]) == base


def test_backtest_prefix_invariance_no_lookahead():
    """Trades closed before bar k must be identical whatever happens after bar k."""
    xs = walk(600, 3)
    a = mk(xs)
    b = mk(xs[:400] + [x * 3 for x in xs[400:]])
    r1 = run_backtest(a, [], P, CostModel(), LIM, FILT, 0, 600 * H, 10_000)
    r2 = run_backtest(b, [], P, CostModel(), LIM, FILT, 0, 600 * H, 10_000)
    early1 = [t for t in r1.trades if t.exit_time < 399 * H]
    early2 = [t for t in r2.trades if t.exit_time < 399 * H]
    assert early1 and early1 == early2


def test_entry_fills_next_bar_open_with_costs():
    xs = [100.0] * 30 + [110.0, 111, 112, 113, 114, 115]
    bars = mk(xs, spread=0.5)
    c = CostModel(0.0005, 0.0001, 0.0002, False)
    r = run_backtest(bars, [], P, c, LIM, FILT, 0, len(bars) * H, 10_000)
    tr = r.trades[0]
    assert tr.side == 1
    assert tr.entry_time == 31 * H                      # signal on bar 30 close -> bar 31 open
    assert tr.entry_price == pytest.approx(bars[31].open * (1 + 0.0003))


def test_stop_and_target_same_bar_assumes_stop():
    xs = [100.0] * 30 + [110.0, 110.0]
    bars = mk(xs, spread=0.5)
    # bar 32: huge range touching both stop and target
    bars.append(Bar(32 * H, 110, 200, 10, 110, 1, 33 * H - 1))
    bars += mk([110.0] * 5)[:0]
    r = run_backtest(bars, [], P, CostModel(funding=False), LIM, FILT, 0, 33 * H, 10_000, take_profit_r=1.0)
    assert r.trades[0].exit_reason == "stop"
    assert r.trades[0].net < 0


def test_gap_through_stop_fills_at_open():
    xs = [100.0] * 30 + [110.0, 110.0]
    bars = mk(xs, spread=0.5)
    bars.append(Bar(32 * H, 50, 51, 49, 50, 1, 33 * H - 1))
    r = run_backtest(bars, [], P, CostModel(0, 0, 0, False), LIM, FILT, 0, 33 * H, 10_000)
    t = r.trades[0]
    assert t.exit_reason == "stop" and t.exit_price == 50


def test_funding_charged_to_longs_when_rate_positive():
    xs = [100.0] * 30 + [110.0] + [110.0] * 20
    bars = mk(xs, spread=0.5)
    fund = [(40 * H, 0.001)]
    r0 = run_backtest(bars, [], P, CostModel(), LIM, FILT, 0, len(bars) * H, 10_000)
    r1 = run_backtest(bars, fund, P, CostModel(), LIM, FILT, 0, len(bars) * H, 10_000)
    assert r1.trades[0].funding > 0
    assert r1.trades[0].net < r0.trades[0].net


def test_one_position_max_and_no_adding():
    bars = mk(walk(2000, 7))
    r = run_backtest(bars, [], P, CostModel(), LIM, FILT, 0, 2000 * H, 10_000)
    for a, b in zip(r.trades, r.trades[1:]):
        assert b.entry_time >= a.exit_time


def test_cost_increase_reduces_pnl():
    bars = mk(walk(1500, 9))
    nets = [run_backtest(bars, [], P, CostModel().scaled(m), LIM, FILT, 0, 1500 * H, 10_000).metrics()["net_pnl"]
            for m in (0, 1, 3)]
    assert nets[0] > nets[1] > nets[2]


# ---- risk sizing -----------------------------------------------------------

def test_size_respects_risk_budget():
    d = size_position(50_000, 1_000, 10_000, LIM, FILT, 0.00075)
    assert d.ok
    assert d.qty * (1_000 + 50_000 * 0.00075 * 2) <= 100.0 + 1e-9
    assert d.qty == floor_step(d.qty, 0.001)


def test_size_capped_by_notional_and_leverage():
    lim = RiskLimits(1_000, 0.02, 500, 2, 50)
    d = size_position(100, 0.5, 5_000, lim, SymbolFilters(0.01, 0.1, 0.1, 1e6, 5), 0.0)
    assert d.ok and d.notional <= 500 + 1e-9
    lim2 = RiskLimits(1_000, 0.02, 1e9, 2, 50)
    d2 = size_position(100, 0.5, 5_000, lim2, SymbolFilters(0.01, 0.1, 0.1, 1e6, 5), 0.0)
    assert d2.notional <= 2_000 + 1e-9                     # 1000 capital * 2x


def test_size_uses_min_of_capital_and_balance():
    lim = RiskLimits(1_000, 0.01, 1e9, 5, 50)
    d = size_position(100, 1, 300, lim, SymbolFilters(0.01, 0.01, 0.01, 1e6, 1), 0.0)
    assert d.risk_budget == pytest.approx(3.0)


def test_skip_when_min_notional_would_exceed_risk():
    lim = RiskLimits(200, 0.005, 1e9, 3, 20)     # 1 USDT risk budget
    d = size_position(90_000, 1_500, 200, lim, FILT, 0.00075)
    assert not d.ok and "risk limit" in d.reason


def test_risk_limits_validation():
    assert RiskLimits(0, 0.01, 1, 1, 1).validate()
    assert RiskLimits(100, 0.2, 1, 1, 1).validate()
    assert RiskLimits(100, 0.01, 1, 50, 1).validate()
    assert not RiskLimits(100, 0.01, 100, 2, 10).validate()


def test_daily_pnl_includes_all_components():
    rows = [{"incomeType": "REALIZED_PNL", "income": "-10"},
            {"incomeType": "COMMISSION", "income": "-1.5"},
            {"incomeType": "FUNDING_FEE", "income": "-0.5"},
            {"incomeType": "TRANSFER", "income": "1000"}]
    assert daily_pnl(rows, -20, -5) == pytest.approx(-27.0)


def test_buy_and_hold_reference():
    bars = mk([100.0] * 10 + [200.0] * 10)
    r = buy_and_hold(bars, [], CostModel(0, 0, 0, False), 0, 20 * H, 1000)
    assert r["net_return_pct"] == pytest.approx(100.0)


def test_three_down_enters_long_after_three_lower_closes_and_exits_on_up_close():
    from tfbot.strategy import StrategyParams, ThreeDownStrategy
    s = ThreeDownStrategy(StrategyParams(entry_len=3, stop_atr_mult=2.0))
    c = [100, 101, 100, 99, 98]
    sig = s.decide(c, c, c, 4, 0, 1.0)
    assert sig.action == "ENTER" and sig.side == 1 and sig.stop_distance == 2.0
    assert s.decide(c + [97], c + [97], c + [97], 5, 1, 1.0).action == "NONE"
    assert s.decide(c + [99], c + [99], c + [99], 5, 1, 1.0).action == "EXIT"
    up = [100, 99, 100, 99, 98]
    assert s.decide(up, up, up, 4, 0, 1.0).action == "NONE"
