"""Engine scenarios against the fault-injecting SimExchange (no network)."""
import json
import os

import pytest

from tfbot import research
from tfbot.cli import main as cli_main
from tfbot.engine import Engine, StateStore
from tfbot.risk import RiskLimits
from tfbot.sim import SimExchange
from tfbot.strategy import StrategyParams

H = 3_600_000
P = StrategyParams(entry_len=10, stop_atr_mult=2.0, atr_len=5)
INFO = {"symbol": "BTCUSDT", "status": "TRADING", "contractType": "PERPETUAL", "filters": [
    {"filterType": "PRICE_FILTER", "tickSize": "0.10", "minPrice": "1", "maxPrice": "1000000"},
    {"filterType": "LOT_SIZE", "stepSize": "0.001", "minQty": "0.001", "maxQty": "1000"},
    {"filterType": "MARKET_LOT_SIZE", "stepSize": "0.001", "minQty": "0.001", "maxQty": "120"},
    {"filterType": "MIN_NOTIONAL", "notional": "100"}]}
LIM = RiskLimits(max_capital=5_000, risk_per_trade=0.01, max_position_notional=20_000,
                 max_leverage=3, daily_max_loss=150)


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


def series(n_flat=40, breakout=None, base=50_000.0):
    closes = [base + (i % 3) * 10 for i in range(n_flat)]
    if breakout:
        closes += breakout
    rows, prev = [], closes[0]
    for i, c in enumerate(closes):
        o = prev
        rows.append([i * H, str(o), str(max(o, c) + 20), str(min(o, c) - 20), str(c), "1", i * H + H - 1])
        prev = c
    return rows


class World:
    def __init__(self, tmp_path, closes_rows, limits=LIM, mode="testnet"):
        self.rows = closes_rows
        self.clock = Clock(len(closes_rows) * H + 5_000)       # 5 s after the last bar closed
        self.ex = SimExchange(INFO, balance=10_000, clock=self.clock, klines_source=lambda now: self.rows)
        self.ex.set_price(float(closes_rows[-1][4]))
        self.tmp = tmp_path
        self.mode = mode
        self.limits = limits
        self.eng = self.new_engine()
        self.eng.st["last_bar"] = int(closes_rows[-2][0])   # bot was already running before the breakout bar

    def new_engine(self):
        return Engine(self.ex, self.mode, "BTCUSDT", "1h", P, self.limits,
                      StateStore(str(self.tmp / "state"), self.mode, "BTCUSDT"), 0.00075,
                      clock=self.clock, sleep=lambda s: None)

    def advance(self, close, n=1):
        for _ in range(n):
            i = len(self.rows)
            o = float(self.rows[-1][4])
            self.rows.append([i * H, str(o), str(max(o, close) + 20), str(min(o, close) - 20), str(close), "1", i * H + H - 1])
        self.clock.t = len(self.rows) * H + 5_000
        self.ex.set_price(close)

    def journal(self):
        with open(self.eng.store.journal_path) as fh:
            return [json.loads(x) for x in fh]


def breakout_world(tmp_path, **kw):
    return World(tmp_path, series(40, [50_800.0]), **kw)


def test_entry_places_verified_stop_and_respects_risk(tmp_path):
    w = breakout_world(tmp_path)
    st = w.eng.step()
    pos = st["position"]
    assert pos and pos["side"] == 1
    assert w.ex.pos_amt == pytest.approx(pos["qty"])
    algos = w.ex.open_algo_orders()
    assert len(algos) == 1 and algos[0]["side"] == "SELL" and algos[0]["closePosition"]
    stop = float(algos[0]["triggerPrice"])
    risk = pos["qty"] * (pos["entry_price"] - stop + pos["entry_price"] * 0.00075 * 2)
    assert risk <= LIM.max_capital * LIM.risk_per_trade * 1.02   # small drift: fill vs reference price
    ev = [e["event"] for e in w.journal()]
    for needed in ("SIGNAL", "RISK_DECISION", "ORDER_SEND", "FILL", "STOP_VERIFIED"):
        assert needed in ev
    sig = [e for e in w.journal() if e["event"] == "SIGNAL"][0]
    assert "high" in sig["reason"]


def test_no_second_position_and_no_adding(tmp_path):
    w = breakout_world(tmp_path)
    w.eng.step()
    q = w.ex.pos_amt
    w.advance(51_500)       # another breakout while long
    w.eng.step()
    assert w.ex.pos_amt == pytest.approx(q)
    assert sum(1 for o in w.ex.orders.values() if not o["reduceOnly"]) == 1


def test_timeout_after_execution_does_not_duplicate(tmp_path):
    w = breakout_world(tmp_path)
    w.ex.fail_next["new_order"] = ["unknown_after"]
    w.eng.step()
    entries = [o for o in w.ex.orders.values() if not o["reduceOnly"]]
    assert len(entries) == 1
    assert w.eng.st["position"] and w.ex.pos_amt > 0
    assert "ORDER_STATUS_UNKNOWN" in [e["event"] for e in w.journal()]


def test_timeout_before_execution_entry_abandoned_not_resent(tmp_path):
    w = breakout_world(tmp_path)
    w.ex.fail_next["new_order"] = ["unknown_before"]
    st = w.eng.step()
    assert not [o for o in w.ex.orders.values() if not o["reduceOnly"]]
    assert w.ex.pos_amt == 0 and st["blocked"]
    w.clock.t += 61_000
    w.eng.step()
    assert w.eng.st["pending"] is None and w.ex.pos_amt == 0      # signal abandoned, not chased


def test_timeout_before_execution_close_is_resent_with_same_id(tmp_path):
    w = breakout_world(tmp_path)
    w.eng.step()
    w.ex.fail_next["new_order"] = ["unknown_before"]
    w.eng.store.write_control({"close_all": True})
    w.eng.step()
    closes = [o for o in w.ex.orders.values() if o["reduceOnly"]]
    assert len(closes) == 1 and w.ex.pos_amt == 0
    assert "ORDER_NOT_FOUND_RESEND" in [e["event"] for e in w.journal()]


def test_unknown_status_and_query_outage_blocks_new_entries(tmp_path):
    w = breakout_world(tmp_path)
    w.ex.fail_next["new_order"] = ["unknown_after"]
    w.ex.fail_next["query_order"] = ["unavailable"] * 3
    st = w.eng.step()
    assert any("unknown" in b for b in st["blocked"])
    assert w.eng.st["pending"] is not None          # kept for reconciliation
    st = w.eng.step()                               # queries work again -> reconciled
    assert w.eng.st["pending"] is None and w.eng.st["position"]
    assert len([o for o in w.ex.orders.values() if not o["reduceOnly"]]) == 1


def test_partial_fill_tracks_executed_qty_and_protects_it(tmp_path):
    w = breakout_world(tmp_path)
    w.ex.partial_ratio = 0.4
    w.eng.step()
    pos = w.eng.st["position"]
    order = next(o for o in w.ex.orders.values() if not o["reduceOnly"])
    assert order["status"] == "EXPIRED"
    assert pos["qty"] == pytest.approx(float(order["executedQty"])) == pytest.approx(w.ex.pos_amt)
    assert pos["qty"] < float(order["origQty"])
    assert len(w.ex.open_algo_orders()) == 1
    assert "PARTIAL_ENTRY" in [e["event"] for e in w.journal()]


def test_partial_fill_remaining_order_is_canceled(tmp_path):
    w = breakout_world(tmp_path)
    w.ex.partial_ratio = 0.5
    w.ex.leave_open = True
    w.eng.step()
    order = next(o for o in w.ex.orders.values() if not o["reduceOnly"])
    assert order["status"] == "CANCELED"
    assert w.ex.open_orders() == []
    assert w.eng.st["position"]["qty"] == pytest.approx(w.ex.pos_amt)


def test_protective_stop_rejected_closes_position_and_halts(tmp_path):
    w = breakout_world(tmp_path)
    w.ex.algo_reject = True
    st = w.eng.step()
    assert w.ex.pos_amt == 0
    assert w.eng.st["entries_halted"]
    assert any(lvl == "CRITICAL" for lvl, _ in w.eng.alerts)
    closes = [o for o in w.ex.orders.values() if o["reduceOnly"]]
    assert closes and all(o["reduceOnly"] for o in closes)    # close never increases the position
    w.ex.algo_reject = False
    w.advance(52_000)
    w.eng.step()
    assert w.ex.pos_amt == 0                                   # stays halted


def test_protective_stop_not_visible_triggers_failure_flow(tmp_path):
    w = breakout_world(tmp_path)
    w.ex.algo_vanish = True
    w.eng.step()
    assert w.ex.pos_amt == 0 and w.eng.st["entries_halted"]
    assert "protection failure" in w.eng.st["halt_reason"]


def test_missing_stop_is_restored_on_next_cycle(tmp_path):
    w = breakout_world(tmp_path)
    w.eng.step()
    w.ex.algos.clear()                     # someone deleted it on the exchange
    w.eng.step()
    assert len(w.ex.open_algo_orders()) == 1


def test_restart_reconciles_with_exchange(tmp_path):
    w = breakout_world(tmp_path)
    w.eng.step()
    qty = w.ex.pos_amt
    w.eng = w.new_engine()                 # process restart: state from disk
    st = w.eng.step()
    assert st["position"]["qty"] == pytest.approx(qty)
    assert not st["blocked"]
    assert len(w.ex.open_algo_orders()) == 1


def test_restart_after_crash_with_pending_order(tmp_path):
    w = breakout_world(tmp_path)
    w.ex.fail_next["new_order"] = ["unknown_after"]
    w.ex.fail_next["query_order"] = ["unavailable"] * 3
    w.eng.step()
    assert w.eng.st["pending"]
    w.eng = w.new_engine()
    w.eng.step()
    assert w.eng.st["pending"] is None
    assert w.eng.st["position"]["qty"] == pytest.approx(w.ex.pos_amt)
    assert len([o for o in w.ex.orders.values() if not o["reduceOnly"]]) == 1


def test_restart_detects_stop_out_while_down(tmp_path):
    w = breakout_world(tmp_path)
    w.eng.step()
    w.ex.set_price(40_000)                 # stop triggers on the exchange while bot is offline
    assert w.ex.pos_amt == 0
    w.eng = w.new_engine()
    w.eng.step()
    assert w.eng.st["position"] is None
    assert "POSITION_CLOSED" in [e["event"] for e in w.journal()]


def test_unowned_position_blocks_startup_and_entries(tmp_path):
    w = breakout_world(tmp_path)
    w.ex.pos_amt, w.ex.entry_price = 0.01, 50_000
    rep = w.eng.startup_check()
    assert not rep.ok and any("not in the bot's records" in e for e in rep.errors)
    st = w.eng.step()
    assert st["blocked"]
    assert not [o for o in w.ex.orders.values()]


def test_unowned_open_order_blocks(tmp_path):
    w = breakout_world(tmp_path)
    w.ex.foreign_orders.append({"_kind": "order", "symbol": "ETHUSDT", "clientOrderId": "manual1"})
    rep = w.eng.startup_check()
    assert not rep.ok and any("unowned open order" in e for e in rep.errors)
    w.eng.step()
    assert w.ex.pos_amt == 0


def test_startup_check_sends_no_orders_and_changes_nothing(tmp_path):
    w = breakout_world(tmp_path)
    lev = w.ex.leverage
    rep = w.eng.startup_check()
    assert rep.ok, rep.errors
    assert not w.ex.orders and not w.ex.algos and w.ex.leverage == lev
    forbidden = {"new_order", "new_algo", "cancel_order", "cancel_algo", "set_leverage", "set_margin_type"}
    assert not forbidden & set(w.ex.calls)


def test_hedge_mode_fails_check(tmp_path):
    w = breakout_world(tmp_path)
    w.ex.dual = True
    assert not w.eng.startup_check().ok


def test_connection_loss_blocks_entries_and_alerts(tmp_path):
    w = breakout_world(tmp_path)
    w.ex.down = True
    for _ in range(3):
        st = w.eng.step()
    assert st["phase"] == "exchange_down"
    assert any(lvl == "CRITICAL" and "unreachable" in m for lvl, m in w.eng.alerts)
    assert not w.ex.orders
    w.ex.down = False
    w.clock.t += 10 * 60 * 1000              # came back 10 minutes after the bar closed
    st = w.eng.step()
    assert w.ex.pos_amt == 0 and any("too old" in b for b in st["blocked"])


def test_stale_data_blocks_entry(tmp_path):
    w = breakout_world(tmp_path)
    w.clock.t += 2 * H                       # klines feed stopped updating
    st = w.eng.step()
    assert w.ex.pos_amt == 0
    assert any("stale" in b for b in st["blocked"])


def test_daily_loss_limit_halts_entries_keeps_stop(tmp_path):
    w = breakout_world(tmp_path, limits=RiskLimits(5_000, 0.01, 20_000, 3, 30))
    w.eng.step()
    assert w.ex.pos_amt > 0
    w.ex.set_price(w.ex.entry_price - 35 / w.ex.pos_amt)    # unrealized -35 (< -30 limit), still above stop
    assert w.ex.pos_amt > 0
    w.eng.step()
    day = w.eng.st["day"]
    assert w.eng.st["daily_halt_day"] == day
    assert len(w.ex.open_algo_orders()) == 1       # protection still managed
    assert any("daily loss" in m for _, m in w.eng.alerts)


def test_daily_loss_counts_realized_fees_and_funding(tmp_path):
    w = World(tmp_path, series(40, [50_010.0]))
    w.ex.income_rows += [
        {"incomeType": "REALIZED_PNL", "income": "-120", "time": w.clock.t - 1000, "symbol": "BTCUSDT"},
        {"incomeType": "COMMISSION", "income": "-20", "time": w.clock.t - 1000, "symbol": "BTCUSDT"},
        {"incomeType": "FUNDING_FEE", "income": "-15", "time": w.clock.t - 1000, "symbol": "BTCUSDT"}]
    w.eng.step()
    assert w.eng.st["daily_pnl"] == pytest.approx(-155)
    assert w.eng.st["daily_halt_day"] == w.eng.st["day"]
    w.rows = series(40, [50_010.0, 50_900.0])          # valid breakout now
    w.clock.t = len(w.rows) * H + 5_000
    w.ex.set_price(50_900)
    w.eng.step()
    assert w.ex.pos_amt == 0


def test_min_notional_skip_when_risk_too_small(tmp_path):
    w = breakout_world(tmp_path, limits=RiskLimits(200, 0.001, 1000, 2, 50))
    w.eng.step()
    assert w.ex.pos_amt == 0
    rd = [e for e in w.journal() if e["event"] == "RISK_DECISION"][0]
    assert not rd["ok"] and "risk limit" in rd["reason"]


def test_signal_exit_closes_and_cancels_stop(tmp_path):
    w = breakout_world(tmp_path)
    w.eng.step()
    w.advance(50_700)   # inside channel: hold
    w.eng.step()
    assert w.ex.pos_amt > 0
    w.ex.algos[next(iter(w.ex.algos))]["triggerPrice"] = "1"   # keep stop out of the way
    w.advance(49_000)   # below 5-bar low -> exit signal
    w.eng.step()
    assert w.ex.pos_amt == 0
    w.eng.step()
    assert w.eng.st["position"] is None and w.ex.open_algo_orders() == []


def test_halt_and_close_all_commands(tmp_path):
    w = breakout_world(tmp_path)
    w.eng.step()
    w.eng.store.write_control({"close_all": True})
    w.eng.step()
    assert w.ex.pos_amt == 0 and w.eng.st["entries_halted"]
    w.advance(52_000)
    w.eng.step()
    assert w.ex.pos_amt == 0
    w.eng.store.write_control({"resume_entries": True})
    w.eng.step()
    assert not w.eng.st["entries_halted"]


def test_halt_entries_keeps_existing_stop(tmp_path):
    w = breakout_world(tmp_path)
    w.eng.step()
    w.eng.store.write_control({"halt_entries": True})
    w.eng.step()
    assert w.ex.pos_amt > 0 and len(w.ex.open_algo_orders()) == 1 and w.eng.st["entries_halted"]


def test_client_ids_unique_and_valid(tmp_path):
    import re
    w = breakout_world(tmp_path)
    ids = {w.eng.new_cid("E") for _ in range(500)}
    assert len(ids) == 500
    assert all(re.fullmatch(r"[\.A-Z\:/a-z0-9_-]{1,36}", i) for i in ids)


# ---- live gating via the CLI -------------------------------------------------

def _env(monkeypatch, tmp_path, **extra):
    for k in list(os.environ):
        if k.startswith(("BINANCE_", "MAX_", "DAILY_", "LIVE_", "TFB_")):
            monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("TFB_STATE_DIR", str(tmp_path / "st"))
    monkeypatch.setenv("TFB_ARTIFACTS_DIR", os.path.join(os.path.dirname(__file__), "..", "artifacts"))
    for k, v in extra.items():
        monkeypatch.setenv(k, v)


LIMIT_ENV = dict(MAX_CAPITAL_USDT="500", MAX_RISK_PER_TRADE_PCT="0.5", MAX_POSITION_NOTIONAL_USDT="1000",
                 MAX_LEVERAGE="2", DAILY_MAX_LOSS_USDT="20")


def test_live_refused_without_limits(monkeypatch, tmp_path, capsys):
    _env(monkeypatch, tmp_path, LIVE_TRADING_ENABLED="true", BINANCE_LIVE_API_KEY="k" * 64,
         BINANCE_LIVE_API_SECRET="s" * 64)
    assert cli_main(["run", "--mode", "live", "--env-file", "none"]) == 2
    assert "risk limits missing" in capsys.readouterr().out


def test_live_refused_without_enable_flag_and_by_research_gate(monkeypatch, tmp_path, capsys):
    _env(monkeypatch, tmp_path, BINANCE_LIVE_API_KEY="k" * 64, BINANCE_LIVE_API_SECRET="s" * 64, **LIMIT_ENV)
    assert cli_main(["run", "--mode", "live", "--env-file", "none"]) == 2
    out = capsys.readouterr().out
    assert "LIVE_TRADING_ENABLED" in out and "research gate" in out


def test_unverified_override_is_explicit_and_capped(monkeypatch, tmp_path):
    from argparse import Namespace
    from tfbot.cli import preflight
    from tfbot.config import from_env
    base = dict(LIVE_TRADING_ENABLED="true", BINANCE_LIVE_API_KEY="k" * 64, BINANCE_LIVE_API_SECRET="s" * 64)
    _env(monkeypatch, tmp_path, **base, **LIMIT_ENV)
    assert any(e.startswith("research gate") for e in preflight(from_env("live"), Namespace(mode="live")))
    _env(monkeypatch, tmp_path, TFB_ACCEPT_UNVERIFIED="true", **base, **LIMIT_ENV)
    assert preflight(from_env("live"), Namespace(mode="live")) == []
    _env(monkeypatch, tmp_path, TFB_ACCEPT_UNVERIFIED="true", **base, **dict(LIMIT_ENV, MAX_RISK_PER_TRADE_PCT="2"))
    errs = preflight(from_env("live"), Namespace(mode="live"))
    assert any("MAX_RISK_PER_TRADE_PCT <= 1" in e for e in errs)


def test_env_mode_live_alone_does_not_start_live(monkeypatch, tmp_path, capsys):
    _env(monkeypatch, tmp_path, TFB_MODE="live", LIVE_TRADING_ENABLED="true", **LIMIT_ENV)
    # without --mode live the CLI falls back to paper; status must not touch live state
    assert cli_main(["status", "--env-file", "none"]) == 0
    assert os.path.exists(tmp_path / "st" / "tfbot_paper.log")
    assert not os.path.exists(tmp_path / "st" / "tfbot_live.log")


def test_research_gate_reports_failed_criteria():
    ok, reasons, _ = research.live_gate(os.path.join(os.path.dirname(__file__), "..", "artifacts"), "BTCUSDT", "1h")
    rep = json.load(open(os.path.join(os.path.dirname(__file__), "..", "artifacts", "final_report.json")))
    assert ok == rep["passed"]
    if not ok:
        assert any("final test failed" in r for r in reasons)
    ok2, reasons2, _ = research.live_gate(os.path.join(os.path.dirname(__file__), "..", "artifacts"), "ETHUSDT", "4h")
    assert not ok2 and any("tested on" in r for r in reasons2)


def test_first_start_does_not_trade_an_already_closed_bar(tmp_path):
    w = breakout_world(tmp_path)
    w.eng.st["last_bar"] = 0
    w.eng.step()
    assert w.ex.pos_amt == 0 and "WARM_START" in [e["event"] for e in w.journal()]


def test_entry_not_resent_when_invisible_after_timeout(tmp_path):
    """clientOrderId is unique only among OPEN orders -> never blindly resend an entry."""
    w = breakout_world(tmp_path)
    w.ex.fail_next["new_order"] = ["unknown_after"]
    orig_new = w.ex.new_order

    def new_and_hide(**p):
        try:
            return orig_new(**p)
        finally:
            w.ex.hidden_orders.add(p["newClientOrderId"])
    w.ex.new_order = new_and_hide
    st = w.eng.step()
    assert len([o for o in w.ex.orders.values() if not o["reduceOnly"]]) == 1   # no second entry
    assert w.eng.st["pending"] and st["blocked"]
    assert "ORDER_NOT_FOUND_RESEND" not in [e["event"] for e in w.journal()]


def test_late_visible_fill_is_adopted_and_protected(tmp_path):
    w = breakout_world(tmp_path)
    w.ex.fail_next["new_order"] = ["unknown_after"]
    orig_new = w.ex.new_order

    def new_and_hide(**p):
        try:
            return orig_new(**p)
        finally:
            w.ex.hidden_orders.add(p["newClientOrderId"])
    w.ex.new_order = new_and_hide
    w.eng.step()
    w.clock.t += 61_000                      # grace period over -> pending dropped
    w.eng.step()
    assert w.eng.st["pending"] is None and w.eng.st.get("dropped")
    w.ex.hidden_orders.clear()               # the exchange finally shows the filled order
    w.eng.step()
    assert w.eng.st["position"] and w.eng.st["position"]["qty"] == pytest.approx(w.ex.pos_amt)
    assert len(w.ex.open_algo_orders()) == 1


def test_stop_expired_on_trigger_leads_to_close(tmp_path):
    """Binance re-checks margin when a conditional order triggers; it can EXPIRE instead of filling."""
    w = breakout_world(tmp_path)
    w.eng.step()
    w.ex.stop_expire_on_trigger = True
    stop = float(w.ex.open_algo_orders()[0]["triggerPrice"])
    w.ex.set_price(stop - 50)
    assert w.ex.pos_amt > 0 and not w.ex.open_algo_orders()
    w.eng.step()                             # re-placing the stop would trigger immediately -> close flow
    assert w.ex.pos_amt == 0 and w.eng.st["entries_halted"]


def test_v2_trend_filter_blocks_breakout_against_ema(tmp_path):
    # long uptrend then a downside breakout: EMA trend filter must block the short entry
    rows = series(0, [40_000 + 30 * i for i in range(600)] + [57_000.0] * 30 + [56_000.0])
    w = World(tmp_path, rows)
    w.eng.trend_ema = 400
    w.eng.step()
    assert w.ex.pos_amt == 0
    sig = [e for e in w.journal() if e["event"] == "SIGNAL"][-1]
    assert "EMA" in sig["reason"]
    w2 = World(tmp_path / "b", series(0, [40_000 + 30 * i for i in range(600)] + [57_000.0] * 30 + [56_000.0]))
    w2.eng.step()                                   # v1 takes the short
    assert w2.ex.pos_amt < 0


def test_long_only_never_opens_a_short(tmp_path):
    rows = series(0, [50_000.0] * 60 + [49_000.0])     # plain downside breakout: v1 would short
    w = World(tmp_path, rows)
    w.eng.long_only = True
    w.eng.step()
    assert w.ex.pos_amt == 0
    w2 = World(tmp_path / "b", series(0, [50_000.0] * 60 + [49_000.0]))
    w2.eng.step()
    assert w2.ex.pos_amt < 0


def test_live_v2_blocked_until_forward_test(monkeypatch, tmp_path, capsys):
    _env(monkeypatch, tmp_path, TFB_STRATEGY="v2", LIVE_TRADING_ENABLED="true",
         BINANCE_LIVE_API_KEY="k" * 64, BINANCE_LIVE_API_SECRET="s" * 64, **LIMIT_ENV)
    assert cli_main(["run", "--mode", "live", "--env-file", "none"]) == 2
    assert "forward test not done" in capsys.readouterr().out


def test_dotenv_later_duplicate_line_wins(monkeypatch, tmp_path):
    from tfbot.config import load_dotenv
    for k in ("LIVE_TRADING_ENABLED", "SPOT_BUDGET_USDT"):
        monkeypatch.delenv(k, raising=False)
    f = tmp_path / ".env"
    f.write_text("\ufeffLIVE_TRADING_ENABLED=false\nSPOT_BUDGET_USDT=\n\nLIVE_TRADING_ENABLED=true\nSPOT_BUDGET_USDT=108\n",
                 encoding="utf-8")
    load_dotenv(str(f))
    assert os.environ["LIVE_TRADING_ENABLED"] == "true" and os.environ["SPOT_BUDGET_USDT"] == "108"
