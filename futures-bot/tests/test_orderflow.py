"""Tests for causal order-flow indicators, fail-closed filtering, and frozen hashes."""
import json
import os

import pytest

from tfbot import research, variants
from tfbot.backtest import CostModel, run_backtest
from tfbot.data import Bar
from tfbot.engine import Engine, StateStore
from tfbot.orderflow import (
    OrderFlowDonchian,
    OrderFlowSeries,
    compute_flow_from_raw_klines,
    compute_flow_series,
    depth_imbalance_from_book,
    parse_book_depth_csv,
    parse_metrics_csv,
)
from tfbot.risk import RiskLimits, SymbolFilters
from tfbot.sim import SimExchange
from tfbot.strategy import StrategyParams

H = 3_600_000
P = StrategyParams(entry_len=10, stop_atr_mult=2.0, atr_len=5)
FILT = SymbolFilters(0.1, 0.001, 0.001, 1000, 100.0)
LIM = RiskLimits(10_000, 0.01, 20_000, 3, 500)
INFO = {"symbol": "BTCUSDT", "status": "TRADING", "contractType": "PERPETUAL", "filters": [
    {"filterType": "PRICE_FILTER", "tickSize": "0.10", "minPrice": "1", "maxPrice": "1000000"},
    {"filterType": "LOT_SIZE", "stepSize": "0.001", "minQty": "0.001", "maxQty": "1000"},
    {"filterType": "MARKET_LOT_SIZE", "stepSize": "0.001", "minQty": "0.001", "maxQty": "120"},
    {"filterType": "MIN_NOTIONAL", "notional": "100"}]}


def _bars(closes, spread=1.0):
    out, prev = [], closes[0]
    for i, c in enumerate(closes):
        o = prev
        out.append(Bar(i * H, o, max(o, c) + spread, min(o, c) - spread, c, 100.0, i * H + H - 1))
        prev = c
    return out


def _raw_klines(closes, buy_ratios, vol=100.0, spread=20.0):
    rows, prev = [], closes[0]
    for i, (c, r) in enumerate(zip(closes, buy_ratios)):
        o = prev
        tbv = vol * r
        rows.append([
            i * H, str(o), str(max(o, c) + spread), str(min(o, c) - spread), str(c),
            str(vol), i * H + H - 1, "0", 10, str(tbv), "0", "0",
        ])
        prev = c
    return rows


def test_bar_delta_and_rolling_cvd_with_missing_and_zero_volume():
    bars = _bars([100.0] * 30)
    flow_map = {b.open_time: (100.0, 65.0) for b in bars}
    flow_map[bars[2].open_time] = (0.0, 0.0)       # zero volume -> 0.0 ratio
    del flow_map[bars[4].open_time]                # missing bar -> invalidates overlapping windows

    s = compute_flow_series(bars, flow_map, cvd_window=24)
    assert s.bar_delta[0] == pytest.approx(30.0)
    assert s.delta_ratio[0] == pytest.approx(0.30)
    assert s.bar_delta[2] == pytest.approx(0.0)
    assert s.delta_ratio[2] == pytest.approx(0.0)
    assert s.bar_delta[4] is None
    assert s.delta_ratio[4] is None

    # Warmup (< 23) and windows covering missing bar 4 must be None
    for idx in range(23):
        assert s.cvd_24h[idx] is None
    for idx in range(23, 28):
        assert s.cvd_24h[idx] is None
    # Index 28 covers bars 5..28 (all present, 24 bars * +30 = +720)
    assert s.cvd_24h[28] == pytest.approx(720.0)
    assert s.cvd_24h_ratio[28] == pytest.approx(0.30)


def test_zero_lookahead_orderflow_prefix_invariance():
    closes = [100.0 + (i % 4) * 0.5 for i in range(40)] + [112.0, 113.0, 90.0, 90.0] + [104.0] * 26
    bars_a = _bars(closes, spread=0.5)
    bars_b = _bars(closes[:45] + [300.0 if i % 2 == 0 else 50.0 for i in range(len(closes) - 45)], spread=0.5)

    map_a = {b.open_time: (100.0, 70.0) for b in bars_a}
    map_b = dict(map_a)
    for b in bars_b[45:]:
        map_b[b.open_time] = (1000.0, 50.0)

    flow_a = compute_flow_series(bars_a, map_a)
    flow_b = compute_flow_series(bars_b, map_b)
    Ha, La, Ca = [b.high for b in bars_a], [b.low for b in bars_a], [b.close for b in bars_a]
    Hb, Lb, Cb = [b.high for b in bars_b], [b.low for b in bars_b], [b.close for b in bars_b]

    sa = OrderFlowDonchian(P, bars_a, [], flow_a, trend_ema=10, min_bar_delta_ratio=0.0, require_cvd_24h=True)
    sb = OrderFlowDonchian(P, bars_b, [], flow_b, trend_ema=10, min_bar_delta_ratio=0.0, require_cvd_24h=True)
    atra = sa.precompute(Ha, La, Ca)
    atrb = sb.precompute(Hb, Lb, Cb)
    for t in range(45):
        assert sa.decide(Ha, La, Ca, t, 0, atra[t]) == sb.decide(Hb, Lb, Cb, t, 0, atrb[t])

    ra = run_backtest(bars_a, [], P, CostModel(), LIM, FILT, 0, 70 * H, 10_000, strategy=sa)
    rb = run_backtest(bars_b, [], P, CostModel(), LIM, FILT, 0, 70 * H, 10_000, strategy=sb)
    early_a = [tr for tr in ra.trades if tr.exit_time < 44 * H]
    early_b = [tr for tr in rb.trades if tr.exit_time < 44 * H]
    assert early_a and early_a == early_b


def test_filter_semantics_fail_closed_and_exits_never_blocked():
    # Uptrend breakout on bar 29, then crash exit on bar 30
    up_closes = [100.0] * 29 + [115.0, 90.0]
    bars = _bars(up_closes, spread=0.5)
    H_ = [b.high for b in bars]
    L_ = [b.low for b in bars]
    C_ = [b.close for b in bars]

    # Case 1: aligned positive delta_ratio and cvd_24h -> LONG ENTER allowed
    good_flow = OrderFlowSeries([0.2] * 31, [0.2] * 31, [10.0] * 31, [0.1] * 31)
    s_ok = OrderFlowDonchian(P, bars, [], good_flow, trend_ema=10, min_bar_delta_ratio=0.05, require_cvd_24h=True)
    atr = s_ok.precompute(H_, L_, C_)
    sig = s_ok.decide(H_, L_, C_, 29, 0, atr[29])
    assert sig.action == "ENTER" and sig.side == 1

    # Case 2: negative delta -> blocked
    neg_delta = OrderFlowSeries([-10.0] * 31, [-0.1] * 31, [10.0] * 31, [0.1] * 31)
    s_neg = OrderFlowDonchian(P, bars, [], neg_delta, trend_ema=10, min_bar_delta_ratio=0.0, require_cvd_24h=True)
    assert s_neg.decide(H_, L_, C_, 29, 0, atr[29]).action == "NONE"

    # Case 3: missing/None orderflow -> fail closed on ENTER, NEVER block EXIT
    none_flow = OrderFlowSeries([None] * 31, [None] * 31, [None] * 31, [None] * 31)
    s_none = OrderFlowDonchian(P, bars, [], none_flow, trend_ema=10, min_bar_delta_ratio=0.0, require_cvd_24h=True)
    enter_blk = s_none.decide(H_, L_, C_, 29, 0, atr[29])
    assert enter_blk.action == "NONE" and "orderflow unknown" in enter_blk.reason
    exit_sig = s_none.decide(H_, L_, C_, 30, 1, atr[30])
    assert exit_sig.action == "EXIT" and exit_sig.side == 1

    # Case 4: symmetric SHORT breakout
    dn_closes = [100.0] * 29 + [85.0]
    dn_bars = _bars(dn_closes, spread=0.5)
    Hd, Ld, Cd = [b.high for b in dn_bars], [b.low for b in dn_bars], [b.close for b in dn_bars]
    short_good = OrderFlowSeries([-10.0] * 30, [-0.2] * 30, [-50.0] * 30, [-0.2] * 30)
    s_short_ok = OrderFlowDonchian(P, dn_bars, [], short_good, trend_ema=10, min_bar_delta_ratio=0.05, require_cvd_24h=True)
    atrd = s_short_ok.precompute(Hd, Ld, Cd)
    sig_s = s_short_ok.decide(Hd, Ld, Cd, 29, 0, atrd[29])
    assert sig_s.action == "ENTER" and sig_s.side == -1

    short_bad = OrderFlowSeries([10.0] * 30, [0.2] * 30, [-50.0] * 30, [-0.2] * 30)
    s_short_bad = OrderFlowDonchian(P, dn_bars, [], short_bad, trend_ema=10, min_bar_delta_ratio=0.05, require_cvd_24h=True)
    assert s_short_bad.decide(Hd, Ld, Cd, 29, 0, atrd[29]).action == "NONE"


def test_engine_orderflow_blocks_misaligned_and_allows_aligned(tmp_path):
    closes = [50_000.0 + (i % 3) * 10 for i in range(40)] + [50_800.0]
    # Misaligned breakout bar (buy_ratio=0.3 -> delta_ratio=-0.4)
    bad_rows = _raw_klines(closes, [0.6] * 40 + [0.3])
    clock = lambda: len(bad_rows) * H + 5_000
    ex = SimExchange(INFO, balance=10_000, clock=clock, klines_source=lambda now: bad_rows)
    ex.set_price(50_800.0)
    eng = Engine(ex, "paper", "BTCUSDT", "1h", P, LIM,
                 StateStore(str(tmp_path / "s1"), "paper", "BTCUSDT"), 0.00075,
                 clock=clock, sleep=lambda s: None, trend_ema=10,
                 orderflow_cfg={"min_bar_delta_ratio": 0.0, "require_cvd_24h": True})
    eng.st["last_bar"] = int(bad_rows[-2][0])
    eng.step()
    assert eng.st["position"] is None
    with open(eng.store.journal_path, encoding="utf-8") as fh:
        sigs = [json.loads(line) for line in fh if '"SIGNAL"' in line]
    assert sigs[-1]["action"] == "NONE"
    assert sigs[-1]["bar_delta_ratio"] == pytest.approx(-0.4)
    assert sigs[-1]["cvd_24h"] is not None

    # Aligned breakout bar (buy_ratio=0.7 -> delta_ratio=+0.4, cvd_24h > 0)
    good_rows = _raw_klines(closes, [0.6] * 40 + [0.7])
    ex2 = SimExchange(INFO, balance=10_000, clock=clock, klines_source=lambda now: good_rows)
    ex2.set_price(50_800.0)
    eng2 = Engine(ex2, "paper", "BTCUSDT", "1h", P, LIM,
                  StateStore(str(tmp_path / "s2"), "paper", "BTCUSDT"), 0.00075,
                  clock=clock, sleep=lambda s: None, trend_ema=10,
                  orderflow_cfg={"min_bar_delta_ratio": 0.0, "require_cvd_24h": True})
    eng2.st["last_bar"] = int(good_rows[-2][0])
    eng2.step()
    assert eng2.st["position"] is not None
    assert eng2.st["position"]["side"] == 1


def test_depth_imbalance_and_archive_csv_parsers():
    book = {
        "E": 1_700_000_000_000,
        "bids": [["99.5", "10.0"], ["98.0", "50.0"]],   # 99.5 inside ±1% of 100.0 -> 995.0
        "asks": [["100.5", "4.0"], ["102.0", "50.0"]],   # 100.5 inside ±1% of 100.0 -> 402.0
    }
    snap = depth_imbalance_from_book(book, 1_700_000_010_000, band_pct=1.0, max_stale_ms=60_000)
    assert snap is not None
    assert snap.mid_price == pytest.approx(100.0)
    assert snap.bid_notional == pytest.approx(995.0)
    assert snap.ask_notional == pytest.approx(402.0)
    assert snap.imbalance == pytest.approx((995.0 - 402.0) / (995.0 + 402.0))

    # Stale snapshot -> fail-closed None
    assert depth_imbalance_from_book(book, 1_700_000_100_000, band_pct=1.0, max_stale_ms=60_000) is None

    depth_rows = [
        ["timestamp", "percentage", "depth", "notional"],
        ["2023-01-01 00:00:00", "-1", "100", "3000"],
        ["2023-01-01 00:00:00", "1", "50", "1000"],
        ["2023-01-01 00:00:00", "-5", "200", "6000"],
    ]
    parsed_depth = parse_book_depth_csv(depth_rows, band_pct=1)
    assert len(parsed_depth) == 1
    assert parsed_depth[0][1] == pytest.approx(0.5)

    metrics_rows = [
        ["create_time", "symbol", "sum_open_interest", "sum_open_interest_value",
         "count_toptrader_long_short_ratio", "sum_toptrader_long_short_ratio",
         "count_long_short_ratio", "sum_taker_long_short_vol_ratio"],
        ["2023-01-01 00:05:00", "BTCUSDT", "105580.2", "1745156836.8", "2.09", "1.08", "2.21", "0.55"],
    ]
    parsed_m = parse_metrics_csv(metrics_rows)
    assert len(parsed_m) == 1
    assert parsed_m[0]["symbol"] == "BTCUSDT"
    assert parsed_m[0]["taker_long_short_vol_ratio"] == pytest.approx(0.55)


def test_frozen_code_hashes_unchanged():
    # Head commit dbbf8d1 appended ThreeDownStrategy to strategy.py after candidate_v2.json
    # was frozen; verify our changes left both research and candidate hashes untouched vs HEAD.
    assert research.code_hash() == "4f346d58579143fd64fee1d79669330fcbbf544775a54e445d84199c81d7b818"
    assert variants.cand_hash() == "d5fe11af40b2fc3ed73c645869827eb6643b4e1b91f4fda5f193a0a34ffa8627"
