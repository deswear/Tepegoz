"""Research extensions: no lookahead, flag-off identity with v3, lazy model imports."""
import hashlib
import json
import os
import sys
import zipfile
from pathlib import Path

import pytest

from tfbot.data import Bar
from tfbot.engine import Engine, StateStore, research_filter_applies, research_filters_enabled
from tfbot.orderflow import OrderFlowDonchian, compute_flow_from_raw_klines
from tfbot.risk import RiskLimits, SymbolFilters
from tfbot.sim import SimExchange
from tfbot.strategy import Signal, StrategyParams

from research_ext.adoption import passes
from research_ext.depth_archive import download_days, iter_oi_and_taker, load_depth_events
from research_ext.depth_features import BarFeatures, build_bar_features, entry_allowed
from research_ext.depth_filter import DepthOIFilter
from research_ext.kronos_shadow import (
    CallableBackend,
    DirectionForecast,
    KronosFilterStrategy,
    ModelUnavailable,
    bar_seed,
    hit,
)
from research_ext.live_hook import _latest_ratio, _oi_change, filter_entry
from research_ext.shadow import shadow_record
from research_ext.timesfm_shadow import TimesFMFilterStrategy, assert_allowed_model, range_from_quantiles

H = 3_600_000
P = StrategyParams(entry_len=10, stop_atr_mult=2.0, atr_len=5)
FILT = SymbolFilters(0.1, 0.001, 0.001, 1000, 100.0)
LIM = RiskLimits(10_000, 0.01, 20_000, 3, 500)
INFO = {"symbol": "BTCUSDT", "status": "TRADING", "contractType": "PERPETUAL", "filters": [
    {"filterType": "PRICE_FILTER", "tickSize": "0.10", "minPrice": "1", "maxPrice": "1000000"},
    {"filterType": "LOT_SIZE", "stepSize": "0.001", "minQty": "0.001", "maxQty": "1000"},
    {"filterType": "MARKET_LOT_SIZE", "stepSize": "0.001", "minQty": "0.001", "maxQty": "120"},
    {"filterType": "MIN_NOTIONAL", "notional": "100"}]}
ROOT = Path(__file__).resolve().parents[1]


def _sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def _raw(closes, buy_ratios, vol=100.0, spread=20.0):
    rows, prev = [], closes[0]
    for i, (c, r) in enumerate(zip(closes, buy_ratios)):
        o = prev
        rows.append([
            i * H, str(o), str(max(o, c) + spread), str(min(o, c) - spread), str(c),
            str(vol), i * H + H - 1, "0", 10, str(vol * r), "0", "0",
        ])
        prev = c
    return rows


def _bars(n=6, close=100.0):
    out = []
    for i in range(n):
        out.append(Bar(i * H, close, close + 1, close - 1, close, 10.0, i * H + H - 1))
    return out


def test_live_launchers_and_candidate_v3_bytes_unchanged():
    assert _sha(ROOT / "run_v3_live.py") == "76112df913241f142d4204f1a9c30090976dbec532707b8e2a3b76eafbc8e9b7"
    assert _sha(ROOT / "run_spot_live.py") == "4eebe28b590562755fc6b085a649fa69fa7ab5b6f149d65bf803625152fe6eb9"
    assert _sha(ROOT / "artifacts" / "candidate_v3.json") == "ef12809887a539d6903a22fb7e6a4305687a51cecee0c37a0d6e9027297e9845"
    for name in ("run_v3_live.py", "run_spot_live.py"):
        text = (ROOT / name).read_text(encoding="utf-8").lower()
        assert "research_ext" not in text
        assert "kronos" not in text
        assert "timesfm" not in text


def test_seed_rule_and_live_book_match_the_launcher():
    spec = json.loads((ROOT / "artifacts" / "candidate_kronos_seeds.json").read_text(encoding="utf-8"))
    assert spec["registered_before_evaluation"] is True
    assert spec["seeds"] == [1, 2, 3, 4, 5]
    live = spec["books"]["live_eth_sol_4h"]
    assert live["symbols"] == ["ETHUSDT", "SOLUSDT"]
    assert live["interval"] == "4h"
    assert live["v3"]["entry_len"] == 24
    assert live["v3"]["stop_atr_mult"] == 2.0
    assert live["v3"]["atr_len"] == 14
    assert live["v3"]["trend_ema"] == 100
    assert live["v3"]["orderflow_cfg"] == {"min_bar_delta_ratio": 0.05}
    text = (ROOT / "run_v3_live.py").read_text(encoding="utf-8")
    assert "SYMBOLS = (\"ETHUSDT\", \"SOLUSDT\")" in text
    assert "INTERVAL = \"4h\"" in text
    assert "StrategyParams(entry_len=24, stop_atr_mult=2.0, atr_len=14)" in text
    assert "TREND_EMA = 100" in text
    assert bar_seed(1, 1_700_000_000_000) == bar_seed(1, 1_700_000_000_000)
    assert bar_seed(1, 1_700_000_000_000) != bar_seed(2, 1_700_000_000_000)
    with pytest.raises(ValueError):
        bar_seed(0, 1)


def test_prereg_uses_frozen_v3_params():
    frozen = json.loads((ROOT / "artifacts" / "candidate_v3.json").read_text(encoding="utf-8"))
    for name in ("candidate_depth_oi.json", "candidate_kronos.json", "candidate_timesfm.json"):
        spec = json.loads((ROOT / "artifacts" / name).read_text(encoding="utf-8"))
        assert spec["registered_before_evaluation"] is True
        assert spec["v3"]["entry_len"] == frozen["params"]["entry_len"]
        assert spec["v3"]["stop_atr_mult"] == frozen["params"]["stop_atr_mult"]
        assert spec["v3"]["atr_len"] == frozen["params"]["atr_len"]
        assert spec["v3"]["trend_ema_hours"] == frozen["trend_ema"]
        assert spec["v3"]["orderflow_cfg"] == frozen["orderflow_cfg"]
        assert len(json.loads((ROOT / "artifacts" / "candidate_depth_oi.json").read_text())["variants"]) <= 4


def test_feature_alignment_has_no_lookahead():
    close_times = [H, 2 * H]
    depth = [(H, 0.5), (H + 1, -0.9), (3 * H, 0.99)]
    oi = [(0, 100.0), (H, 110.0), (2 * H, 200.0), (2 * H + 1, 999.0)]
    taker = [(H, 1.2), (2 * H + 1, 0.1)]
    feats = build_bar_features(close_times, depth, oi, taker, bar_ms=H, oi_lookback_ms=H, max_age_bars=1)
    assert feats[0].depth_imbalance == pytest.approx(0.5)
    assert feats[0].oi_change_pct == pytest.approx(0.10)
    assert feats[0].taker_ls_ratio == pytest.approx(1.2)
    assert feats[1].depth_imbalance == pytest.approx(-0.9)
    assert feats[1].taker_ls_ratio == pytest.approx(1.2)
    # A print after the close, and a later revision of history, must not move bar 0.
    leaked = list(depth) + [(H - 10, 0.0)]
    again = build_bar_features(close_times, leaked, oi, taker, bar_ms=H, oi_lookback_ms=H, max_age_bars=1)
    assert again[0] == feats[0]
    stale = build_bar_features([5 * H], [(H, 0.4)], [], [], bar_ms=H, oi_lookback_ms=H, max_age_bars=1)
    assert stale[0].depth_imbalance is None


def test_depth_rules_match_prereg_and_fail_closed():
    assert entry_allowed("depth_imb_010", 1, BarFeatures(0.10, None, None))[0] is False
    assert entry_allowed("depth_imb_010", 1, BarFeatures(0.11, None, None))[0] is True
    assert entry_allowed("depth_imb_010", -1, BarFeatures(-0.11, None, None))[0] is True
    assert entry_allowed("depth_imb_010", -1, BarFeatures(0.11, None, None))[0] is False
    assert entry_allowed("depth_imb_020", 1, BarFeatures(0.15, None, None))[0] is False
    assert entry_allowed("oi_up_24h", 1, BarFeatures(None, 0.0, None))[0] is False
    assert entry_allowed("oi_up_24h", 1, BarFeatures(None, 0.01, None))[0] is True
    assert entry_allowed("oi_up_24h", 1, BarFeatures(None, None, None))[0] is False
    assert entry_allowed("taker_ls_agree", 1, BarFeatures(None, None, 1.0))[0] is False
    assert entry_allowed("taker_ls_agree", 1, BarFeatures(None, None, 1.1))[0] is True
    assert entry_allowed("taker_ls_agree", -1, BarFeatures(None, None, 0.9))[0] is True
    assert entry_allowed("not_a_variant", 1, BarFeatures(1, 1, 1))[0] is False


def test_filter_blocks_entries_not_exits():
    class Inner:
        p = P

        def precompute(self, highs, lows, closes):
            return [1.0] * len(closes)

        def decide(self, highs, lows, closes, t, position_side, atr):
            if position_side:
                return Signal("EXIT", position_side, reason="exit")
            return Signal("ENTER", 1, 1.0, 2.0, "enter")

    feat = [BarFeatures(None, None, None)]
    strat = DepthOIFilter(Inner(), feat, "depth_imb_010")
    blocked = strat.decide([1], [1], [1], 0, 0, 1.0)
    assert blocked.action == "NONE"
    exiting = strat.decide([1], [1], [1], 0, 1, 1.0)
    assert exiting.action == "EXIT"


def test_archive_cache_reads_zip_and_skips_404(tmp_path, monkeypatch):
    import research_ext.depth_archive as arc

    def fake_fetch(url, path):
        if "2099-01-02" in url:
            return False
        os.makedirs(os.path.dirname(path), exist_ok=True)
        csv = "timestamp,percentage,depth,notional\n2023-01-01 00:00:00,-1,1,300\n2023-01-01 00:00:00,1,1,100\n"
        with zipfile.ZipFile(path, "w") as z:
            z.writestr("book.csv", csv)
        return True

    monkeypatch.setattr(arc.data, "_fetch_zip", fake_fetch)
    summary = download_days("BTCUSDT", "bookDepth", "2099-01-01", "2099-01-02", str(tmp_path), workers=2)
    assert summary["cached"] == 1 and summary["missing"] == 1
    events = load_depth_events("BTCUSDT", "2099-01-01", "2099-01-02", str(tmp_path), band_pct=1)
    assert len(events) == 1
    assert events[0][1] == pytest.approx(0.5)


def test_metrics_rows_keep_oi_when_top_trader_is_blank():
    rows = [[
        "2022-12-01 00:00:00", "BTCUSDT", "127166.35", "2181544268.78", "", "", "1.25", "0.80",
    ], [
        "2022-12-01 00:05:00", "BTCUSDT", "1", "", "", "", "1.2", "0.5",
    ]]
    parsed = list(iter_oi_and_taker(rows))
    assert len(parsed) == 1
    assert parsed[0][1] == pytest.approx(2181544268.78)
    assert parsed[0][2] == pytest.approx(0.80)


def test_adoption_thresholds_match_v3_rule():
    base = {"profit_factor": 1.5, "net_return_pct": 10.0, "trades": 80, "max_drawdown_pct": 20.0}
    base2 = {"net_return_pct": 4.0}
    good = {"profit_factor": 1.55, "net_return_pct": 11.0, "trades": 50, "max_drawdown_pct": 30.0}
    assert passes(good, {"net_return_pct": 4.1}, base, base2) is True
    short = dict(good, trades=49)
    assert passes(short, {"net_return_pct": 5}, base, base2) is False
    thin = dict(good, profit_factor=1.54)
    assert passes(thin, {"net_return_pct": 5}, base, base2) is False
    deep = dict(good, max_drawdown_pct=30.01)
    assert passes(deep, {"net_return_pct": 5}, base, base2) is False
    assert passes(good, {"net_return_pct": 4.0}, base, base2) is False


def test_public_metric_parsers_ignore_future_rows():
    now = 1_700_000_000_000
    rows = [
        {"timestamp": now - 86_400_000, "sumOpenInterestValue": "100"},
        {"timestamp": now, "sumOpenInterestValue": "110"},
        {"timestamp": now + 60_000, "sumOpenInterestValue": "999"},
    ]
    assert _oi_change(rows, now) == pytest.approx(0.10)
    ratio_rows = [
        {"timestamp": now - 1000, "buySellRatio": "1.4"},
        {"timestamp": now + 1000, "buySellRatio": "0.2"},
    ]
    assert _latest_ratio(ratio_rows, now) == pytest.approx(1.4)


def test_flags_default_off_and_do_not_import_models(monkeypatch):
    for name in ("TFB_DEPTH_OI_FILTER", "TFB_KRONOS_FILTER", "TFB_TIMESFM_FILTER"):
        monkeypatch.delenv(name, raising=False)
    assert research_filters_enabled() is False
    assert research_filter_applies({"min_bar_delta_ratio": 0.05}) is False
    monkeypatch.setenv("TFB_DEPTH_OI_FILTER", "depth_imb_010")
    assert research_filter_applies(None) is False
    assert research_filter_applies({"min_bar_delta_ratio": 0.05}) is True
    import research_ext.kronos_shadow
    import research_ext.timesfm_shadow
    assert "torch" not in sys.modules
    assert "timesfm" not in sys.modules


def test_filter_entry_is_lazy_and_fail_closed(monkeypatch):
    for name in ("TFB_DEPTH_OI_FILTER", "TFB_KRONOS_FILTER", "TFB_TIMESFM_FILTER"):
        monkeypatch.delenv(name, raising=False)
    sig = Signal("ENTER", 1, 1.0, 5.0, "enter")
    called = {"n": 0}

    def boom(*a, **k):
        called["n"] += 1
        raise AssertionError("fetcher should not run")

    assert filter_entry(sig, symbol="BTCUSDT", interval="1h", closed_klines=[], atr=1.0,
                        feature_source=boom) is sig
    assert called["n"] == 0
    exit_sig = Signal("EXIT", 1, reason="exit")
    monkeypatch.setenv("TFB_DEPTH_OI_FILTER", "depth_imb_010")
    assert filter_entry(exit_sig, symbol="BTCUSDT", interval="1h", closed_klines=[], atr=1.0,
                        feature_source=boom).action == "EXIT"

    def features(*a, **k):
        return BarFeatures(-0.5, None, None)

    blocked = filter_entry(sig, symbol="BTCUSDT", interval="1h", closed_klines=[], atr=1.0,
                           feature_source=features)
    assert blocked.action == "NONE"
    monkeypatch.delenv("TFB_DEPTH_OI_FILTER")
    monkeypatch.setenv("TFB_KRONOS_FILTER", "agree")

    class Down:
        def direction_from_klines(self, raw):
            return -1

    assert filter_entry(sig, symbol="BTCUSDT", interval="1h", closed_klines=[[0] * 12], atr=1.0,
                        kronos_backend=Down()).action == "NONE"
    assert "torch" not in sys.modules
    monkeypatch.delenv("TFB_KRONOS_FILTER")
    monkeypatch.setenv("TFB_TIMESFM_FILTER", "range")

    class Wide:
        def forecast_range(self, closes):
            return 50.0

    class Tight:
        def forecast_range(self, closes):
            return 1.0

    assert filter_entry(sig, symbol="BTCUSDT", interval="1h", closed_klines=[], atr=1.0,
                        timesfm_backend=Wide()).action == "NONE"
    assert filter_entry(sig, symbol="BTCUSDT", interval="1h", closed_klines=[], atr=1.0,
                        timesfm_backend=Tight()).action == "ENTER"


def test_kronos_prefix_has_no_lookahead_and_timesfm_refuses_v3_weights():
    bars_a = _bars(8)
    bars_b = _bars(8)
    bars_b[7] = Bar(7 * H, 1, 2, 0, 50.0, 10.0, 7 * H + H - 1)

    def fn(prefix):
        return DirectionForecast(1 if prefix[-1].close >= 100 else -1, prefix[-1].close + 1, prefix[-1].close, "fake")

    backend = CallableBackend(fn)

    class Inner:
        p = P

        def precompute(self, H_, L, C):
            return [1.0] * len(C)

        def decide(self, H_, L, C, t, position_side, atr):
            if position_side:
                return Signal("EXIT", position_side, reason="exit")
            return Signal("ENTER", 1, 1.0, 2.0, "enter")

    sa = KronosFilterStrategy(Inner(), backend, bars_a)
    sb = KronosFilterStrategy(Inner(), backend, bars_b)
    assert sa.decide([1], [1], [1], 3, 0, 1.0).action == "ENTER"
    assert sb.decide([1], [1], [1], 3, 0, 1.0).action == "ENTER"
    assert backend.seen_lengths == [4, 4]
    assert hit(1, 100, 101) is True
    assert hit(1, 100, 100) is False
    assert hit(0, 100, 101) is False
    assert_allowed_model("google/timesfm-2.5-200m-pytorch")
    with pytest.raises(ModelUnavailable):
        assert_allowed_model("google/timesfm-3.0-200m-pytorch")

    q = [[[0, 10, 0, 0, 0, 0, 0, 0, 0, 12],
          [0, 11, 0, 0, 0, 0, 0, 0, 0, 18],
          [0, 9, 0, 0, 0, 0, 0, 0, 0, 13]]]
    assert range_from_quantiles(q) == pytest.approx(9.0)

    class Range:
        def forecast_range(self, closes):
            assert len(closes) == 4
            return 100.0

    wide = TimesFMFilterStrategy(Inner(), Range())
    assert wide.decide([1, 1, 1, 1], [1, 1, 1, 1], [1, 1, 1, 1], 3, 0, 1.0).action == "NONE"
    assert wide.decide([1], [1], [1], 0, 1, 1.0).action == "EXIT"


def _engine(tmp_path, rows, orderflow_cfg):
    clock = lambda: len(rows) * H + 5_000
    ex = SimExchange(INFO, balance=10_000, clock=clock, klines_source=lambda now: rows)
    ex.set_price(50_800.0)
    eng = Engine(ex, "paper", "BTCUSDT", "1h", P, LIM,
                 StateStore(str(tmp_path), "paper", "BTCUSDT"), 0.00075,
                 clock=clock, sleep=lambda s: None, trend_ema=10, orderflow_cfg=orderflow_cfg)
    eng.st["last_bar"] = int(rows[-2][0])
    return eng


def _signal(eng):
    with open(eng.store.journal_path, encoding="utf-8") as fh:
        rows = [json.loads(line) for line in fh if '"SIGNAL"' in line]
    return rows[-1]


def test_flag_off_engine_matches_plain_v3_and_does_not_import_hook(tmp_path, monkeypatch):
    for name in ("TFB_DEPTH_OI_FILTER", "TFB_KRONOS_FILTER", "TFB_TIMESFM_FILTER"):
        monkeypatch.delenv(name, raising=False)
    closes = [50_000.0 + (i % 3) * 10 for i in range(40)] + [50_800.0]
    rows = _raw(closes, [0.6] * 40 + [0.7])
    sys.modules.pop("research_ext.live_hook", None)
    eng = _engine(tmp_path / "off", rows, {"min_bar_delta_ratio": 0.0})
    eng.step()
    assert "research_ext.live_hook" not in sys.modules
    assert "torch" not in sys.modules
    assert eng.st["position"] is not None and eng.st["position"]["side"] == 1
    logged = _signal(eng)

    bars = [Bar(int(k[0]), float(k[1]), float(k[2]), float(k[3]), float(k[4]), float(k[5]), int(k[6])) for k in rows]
    flow = compute_flow_from_raw_klines(rows)
    direct = OrderFlowDonchian(P, bars, [], flow, trend_ema=10, min_bar_delta_ratio=0.0)
    H_ = [b.high for b in bars]
    L_ = [b.low for b in bars]
    C_ = [b.close for b in bars]
    atr = direct.precompute(H_, L_, C_)
    sig = direct.decide(H_, L_, C_, len(bars) - 1, 0, atr[-1])
    assert logged["action"] == sig.action == "ENTER"
    assert logged["side"] == sig.side
    assert logged["reason"] == sig.reason

    sys.modules.pop("research_ext.live_hook", None)
    monkeypatch.setenv("TFB_KRONOS_FILTER", "agree")
    eng_spot = _engine(tmp_path / "spot", rows, None)
    eng_spot.step()
    assert "research_ext.live_hook" not in sys.modules


def test_flag_on_can_block_entry(tmp_path, monkeypatch):
    monkeypatch.setenv("TFB_DEPTH_OI_FILTER", "depth_imb_010")
    monkeypatch.delenv("TFB_KRONOS_FILTER", raising=False)
    monkeypatch.delenv("TFB_TIMESFM_FILTER", raising=False)
    import research_ext.live_hook as hook
    monkeypatch.setattr(hook, "filter_entry", lambda sig, **kw: Signal("NONE", reason="blocked by test"))
    closes = [50_000.0 + (i % 3) * 10 for i in range(40)] + [50_800.0]
    rows = _raw(closes, [0.6] * 40 + [0.7])
    eng = _engine(tmp_path / "on", rows, {"min_bar_delta_ratio": 0.0})
    eng.step()
    assert eng.st["position"] is None
    assert _signal(eng)["action"] == "NONE"
    assert "blocked by test" in _signal(eng)["reason"]


def test_shadow_log_does_not_flip_the_v3_action():
    closes = [50_000.0 + (i % 3) * 10 for i in range(40)] + [50_800.0]
    rows = _raw(closes, [0.6] * 40 + [0.7])
    empty = BarFeatures(None, None, None)
    rec = shadow_record(rows, empty, params=P, trend_ema=10, orderflow_cfg={"min_bar_delta_ratio": 0.0},
                        symbol="ETHUSDT", interval="1h")
    assert rec["orders"] is False
    assert rec["v3_action"] == "ENTER"
    assert rec["filters"]["depth_imb_010"]["allow"] is False
    agree = shadow_record(rows, BarFeatures(0.4, 0.1, 1.2), params=P, trend_ema=10,
                          orderflow_cfg={"min_bar_delta_ratio": 0.0}, symbol="ETHUSDT", interval="1h")
    assert agree["v3_action"] == "ENTER"
    assert agree["filters"]["depth_imb_010"]["allow"] is True
    assert agree["filters"]["oi_up_24h"]["allow"] is True
    from research_ext.run_v3_of_shadow import INTERVAL, ORDERFLOW_CFG, PARAMS, SYMBOLS, TREND_EMA
    text = (ROOT / "run_v3_live.py").read_text(encoding="utf-8")
    assert 'SYMBOLS = ("ETHUSDT", "SOLUSDT")' in text
    assert SYMBOLS == ("ETHUSDT", "SOLUSDT")
    assert INTERVAL == "4h" and "INTERVAL = \"4h\"" in text
    assert PARAMS == StrategyParams(24, 2.0, 14)
    assert TREND_EMA == 100 and "TREND_EMA = 100" in text
    assert ORDERFLOW_CFG == {"min_bar_delta_ratio": 0.05}
