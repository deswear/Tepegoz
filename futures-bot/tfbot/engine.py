"""Trading engine shared by paper / testnet / live.

One `step()` = one polling cycle:
  control commands -> exchange snapshot -> resolve in-flight order -> reconcile
  position/orders with local state -> ensure exchange-side stop -> daily loss ->
  new closed bar? -> strategy decision -> orders.
Any doubt (stale data, outage, unknown order status, unowned order/position)
blocks NEW entries; protective stops and exits keep being managed.
"""
from __future__ import annotations

import datetime as dt
import json
import logging
import math
import os
import secrets
import shutil
import time
from dataclasses import dataclass, field
from typing import Callable, Optional

from .exchange import ExchangeError, NotFound, Rejected, Unavailable, UnknownStatus
from .hardening import append_chained_journal
from .risk import RiskLimits, SymbolFilters, daily_pnl, fmt, round_tick, size_position
from .strategy import DonchianStrategy, Signal, StrategyParams

log = logging.getLogger("tfbot.engine")

# Opt-in research filters. Empty / 0 / false / off keeps the v3 decision unchanged
# and does not import research_ext, Kronos, or TimesFM.
_RESEARCH_FLAG_NAMES = ("TFB_DEPTH_OI_FILTER", "TFB_KRONOS_FILTER", "TFB_TIMESFM_FILTER")
_RESEARCH_FLAG_OFF = {"", "0", "false", "off", "no", "none"}


def research_filters_enabled() -> bool:
    for name in _RESEARCH_FLAG_NAMES:
        if os.environ.get(name, "").strip().lower() not in _RESEARCH_FLAG_OFF:
            return True
    return False


def research_filter_applies(orderflow_cfg) -> bool:
    """v3 order-flow sleeves only. Spot and v1/v2 engines never consult the flags."""
    return bool(orderflow_cfg) and research_filters_enabled()


def apply_research_filters(sig: Signal, *, symbol: str, interval: str, closed_klines, atr: float) -> Signal:
    """Lazy entry filter. Exits are returned untouched. Errors fail closed on entries."""
    if sig.action != "ENTER":
        return sig
    try:
        from research_ext.live_hook import filter_entry
        return filter_entry(sig, symbol=symbol, interval=interval, closed_klines=closed_klines, atr=atr)
    except Exception as exc:
        log.warning("research filter fail-closed (%s)", type(exc).__name__)
        return Signal("NONE", reason=f"research filter error: {type(exc).__name__}")

INTERVAL_MS = {"1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000,
               "2h": 7_200_000, "4h": 14_400_000, "6h": 21_600_000, "12h": 43_200_000, "1d": 86_400_000}
TERMINAL = {"FILLED", "CANCELED", "EXPIRED", "REJECTED", "EXPIRED_IN_MATCH"}
CID_PREFIX = "tfb"


class StateStore:
    def __init__(self, state_dir: str, mode: str, symbol: str):
        os.makedirs(state_dir, exist_ok=True)
        base = os.path.join(state_dir, f"{mode}_{symbol}")
        self.path, self.journal_path, self.control_path = base + "_state.json", base + "_journal.jsonl", base + "_control.json"

    def load(self) -> dict:
        if os.path.exists(self.path):
            try:
                with open(self.path, encoding="utf-8") as fh:
                    return json.load(fh)
            except json.JSONDecodeError as exc:
                raise RuntimeError(f"corrupt state file {self.path}; refusing to silently reset") from exc
        return {}

    def save(self, state: dict) -> None:
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(state, fh, indent=1, sort_keys=True)
            fh.flush()
            os.fsync(fh.fileno())
        if os.path.exists(self.path):
            try:
                shutil.copyfile(self.path, self.path + ".bak")
            except OSError:
                pass
        os.replace(tmp, self.path)

    def journal(self, rec: dict) -> None:
        append_chained_journal(self.journal_path, rec)

    def read_control(self) -> dict:
        if not os.path.exists(self.control_path):
            return {}
        try:
            with open(self.control_path, encoding="utf-8") as fh:
                return json.load(fh)
        except (ValueError, OSError):
            return {}

    def write_control(self, ctl: dict) -> None:
        tmp = self.control_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(ctl, fh)
        os.replace(tmp, self.control_path)


@dataclass
class CheckReport:
    ok: bool = True
    errors: list = field(default_factory=list)
    warnings: list = field(default_factory=list)
    info: dict = field(default_factory=dict)

    def fail(self, msg):
        self.ok = False
        self.errors.append(msg)


class Engine:
    def __init__(self, ex, mode: str, symbol: str, interval: str, params: StrategyParams,
                 limits: RiskLimits, store: StateStore, cost_rate: float,
                 max_entry_slippage: float = 0.001, max_signal_delay_ms: int = 300_000,
                 down_alert_after: int = 3, clock: Callable[[], int] = lambda: int(time.time() * 1000),
                 sleep: Callable[[float], None] = time.sleep, query_retries: int = 3,
                 assumed_taker_fee: float = 0.0005, require_isolated: bool = True,
                 trend_ema: Optional[int] = None, long_only: bool = False,
                 orderflow_cfg: Optional[dict] = None,
                 allowed_external_symbols: Optional[set[str]] = None):
        self.ex, self.mode, self.symbol, self.interval = ex, mode, symbol, interval
        self.ims = INTERVAL_MS[interval]
        self.strategy = DonchianStrategy(params)
        self.params = params
        self.trend_ema = trend_ema            # v2 candidate: EMA trend filter on entries
        self.long_only = long_only            # spot-like: never open shorts
        self.orderflow_cfg = dict(orderflow_cfg) if orderflow_cfg else None
        self.allowed_external_symbols = {s.upper() for s in (allowed_external_symbols or ())} - {self.symbol}
        self.kline_limit = 1500 if trend_ema else 1000
        self.limits = limits
        self.store = store
        self.cost_rate = cost_rate
        self.max_slip = max_entry_slippage
        self.max_delay = max_signal_delay_ms
        self.down_alert_after = down_alert_after
        self.clock, self.sleep = clock, sleep
        self.query_retries = query_retries
        self.assumed_taker_fee = assumed_taker_fee
        self.require_isolated = require_isolated
        self.filters: Optional[SymbolFilters] = None
        self.failures = 0
        self.alerts: list[tuple[str, str]] = []
        self.blocked: list[str] = []   # reasons new entries are blocked in this cycle
        self.st = store.load()
        self.st.setdefault("owned_orders", [])
        self.st.setdefault("owned_algos", [])
        self.st.setdefault("seq", 0)
        self.st.setdefault("session", f"{self.symbol[:3].lower()}{secrets.token_hex(3)}")
        self.st.setdefault("entries_halted", False)
        self.st.setdefault("halt_reason", "")
        self.st.setdefault("position", None)
        self.st.setdefault("pending", None)
        self.st.setdefault("last_bar", 0)
        self.st.setdefault("day", "")
        self.st.setdefault("unrealized_day_start", 0.0)
        self.st.setdefault("daily_halt_day", "")

    # -- infrastructure ---------------------------------------------------------
    def save(self):
        self.store.save(self.st)

    def journal(self, event: str, **kw):
        rec = {"t": self.clock(), "mode": self.mode, "symbol": self.symbol, "event": event, **kw}
        self.store.journal(rec)
        log.info("%s %s", event, json.dumps(kw, sort_keys=True, default=str))

    def alert(self, level: str, msg: str):
        self.alerts.append((level, msg))
        self.journal("ALERT", level=level, msg=msg)
        (log.critical if level == "CRITICAL" else log.warning)("%s: %s", level, msg)

    def new_cid(self, kind: str) -> str:
        self.st["seq"] += 1
        m = {"paper": "p", "testnet": "t", "live": "l"}.get(self.mode, "x")
        cid = f"{CID_PREFIX}{m}-{kind}-{self.st['session']}-{self.st['seq']}"
        assert len(cid) <= 36
        return cid

    def _wait(self, attempt: int):
        self.sleep(min(0.5 * 2 ** attempt, 5.0))

    # -- idempotent submission --------------------------------------------------
    def _submit(self, place: Callable[[], dict], query: Callable[[], dict], resend: bool = True) -> dict:
        """Place once; on unknown status query by client id before any resend (same id).

        Binance only rejects a duplicate client id while the first order is still OPEN, so an
        order that already filled could be executed twice by a resend. Entries therefore never
        resend (resend=False): the signal is abandoned and reconciled later. reduceOnly closes
        and closePosition stops may resend because they cannot increase the position.
        """
        try:
            return place()
        except UnknownStatus as e:
            self.journal("ORDER_STATUS_UNKNOWN", error=str(e))
        except Rejected as e:
            if e.code != -4116:   # duplicated client id -> it exists, query it
                raise
        all_not_found = True
        for attempt in range(self.query_retries):
            self._wait(attempt)
            try:
                return query()
            except NotFound:
                continue
            except (Unavailable, UnknownStatus):
                all_not_found = False
        if not all_not_found:
            raise UnknownStatus("order status still unknown after queries")
        if not resend:
            raise UnknownStatus("order not visible after timeout; not resending (could duplicate)")
        self.journal("ORDER_NOT_FOUND_RESEND")
        try:
            return place()          # same client id: the exchange rejects a duplicate
        except Rejected as e:
            if e.code == -4116:
                return query()
            raise

    # -- checks -----------------------------------------------------------------
    def load_filters(self) -> SymbolFilters:
        info = self.ex.exchange_info_symbol(self.symbol)
        if info.get("status") != "TRADING" or info.get("contractType") != "PERPETUAL":
            raise Rejected(f"{self.symbol} is not a TRADING perpetual (status={info.get('status')})")
        self.filters = SymbolFilters.from_exchange_info(info)
        return self.filters

    def startup_check(self) -> CheckReport:
        """Read-only. Never places/cancels orders or changes account settings."""
        r = CheckReport()
        try:
            st = self.ex.server_time()
            r.info["clock_skew_ms"] = st - self.clock()
            f = self.load_filters()
            r.info["filters"] = f.__dict__
            if self.ex.position_mode_dual():
                r.fail("account is in Hedge Mode; switch to One-way mode")
            if self.ex.multi_assets():
                r.fail("Multi-Assets mode is on; single-asset mode is required (isolated margin)")
            acct = self.ex.account()
            avail = self._available(acct)
            r.info["available_usdt"] = avail
            if avail <= 0:
                r.fail("no available USDT balance")
            cfg = self.ex.symbol_config(self.symbol)
            r.info["symbol_config"] = {k: cfg.get(k) for k in ("leverage", "marginType")}
            if cfg.get("leverage") and float(cfg["leverage"]) > self.limits.max_leverage:
                r.warnings.append(f"exchange leverage {cfg['leverage']} > cap {self.limits.max_leverage}; "
                                  f"`run` lowers it before trading")
            try:
                cr = self.ex.commission_rate(self.symbol)
                taker = float(cr.get("takerCommissionRate", "nan"))
                r.info["taker_fee"] = taker
                if not taker <= self.assumed_taker_fee:
                    msg = f"taker fee {taker} > backtest assumption {self.assumed_taker_fee}"
                    (r.fail if self.mode == "live" else r.warnings.append)(msg)
            except ExchangeError as e:
                r.warnings.append(f"commission rate not readable: {e}")
            problems = self.ownership_problems(self.ex.positions(), self.ex.open_orders(), self.ex.open_algo_orders())
            for p in problems:
                r.fail(p)
            kl = self.ex.klines(self.symbol, self.interval, self.kline_limit)
            fresh, why = self._fresh(kl, st)
            r.info["data_fresh"] = fresh
            if not fresh:
                r.warnings.append(why)
        except ExchangeError as e:
            r.fail(f"exchange not reachable / error: {type(e).__name__}: {e}")
        return r

    @staticmethod
    def _available(acct: dict) -> float:
        for a in acct.get("assets", []):
            if a.get("asset") == "USDT":
                return float(a.get("availableBalance", 0))
        return float(acct.get("availableBalance", 0))

    def ownership_problems(self, positions, orders, algos) -> list[str]:
        out = []
        owned_o, owned_a = set(self.st["owned_orders"]), set(self.st["owned_algos"])
        for p in positions:
            amt = float(p.get("positionAmt", 0))
            if not amt:
                continue
            if p["symbol"] != self.symbol:
                if p["symbol"] in self.allowed_external_symbols:
                    continue
                out.append(f"unowned position {p['symbol']} {amt}")
            elif not self.st["position"] and not self.st["pending"]:
                out.append(f"position {p['symbol']} {amt} is not in the bot's records")
            elif self.st["position"] and math.copysign(1, amt) != self.st["position"]["side"]:
                out.append(f"position side mismatch on {p['symbol']}: exchange {amt}")
        for o in orders:
            sym = o.get("symbol")
            if sym != self.symbol and sym in self.allowed_external_symbols:
                continue
            if o.get("clientOrderId") not in owned_o:
                out.append(f"unowned open order {sym} {o.get('clientOrderId')}")
        for a in algos:
            sym = a.get("symbol")
            if sym != self.symbol and sym in self.allowed_external_symbols:
                continue
            if a.get("clientAlgoId") not in owned_a:
                out.append(f"unowned open algo order {sym} {a.get('clientAlgoId')}")
        return out

    def _fresh(self, kl: list, server_time: int) -> tuple[bool, str]:
        closed = [k for k in kl if int(k[6]) < server_time]
        if not closed:
            return False, "no closed klines"
        expected = (server_time // self.ims) * self.ims - self.ims
        if int(closed[-1][0]) != expected:
            return False, f"latest closed kline {closed[-1][0]} != expected {expected} (stale data)"
        return True, ""

    def prepare(self) -> None:
        """Account settings changed only right before trading (not by `check`)."""
        if self.filters is None:
            self.load_filters()
        lev = max(1, int(math.floor(self.limits.max_leverage)))
        if self.require_isolated and not any(float(p.get("positionAmt", 0)) for p in self.ex.positions()
                                             if p["symbol"] == self.symbol):
            self.ex.set_margin_type(self.symbol, "ISOLATED")
        self.ex.set_leverage(self.symbol, lev)
        self.journal("PREPARED", leverage=lev)

    # -- order helpers ------------------------------------------------------------
    def _place_order(self, kind: str, side: str, qty: float, price: Optional[float], reduce_only: bool,
                     extra: Optional[dict] = None) -> dict:
        cid = self.new_cid(kind)
        self.st["owned_orders"].append(cid)
        self.st["pending"] = {"kind": kind, "cid": cid, "side": side, "qty": qty, "t": self.clock(), **(extra or {})}
        self.save()   # write-ahead: a restart will query this id instead of resending blindly
        p = {"symbol": self.symbol, "side": side, "quantity": fmt(qty, self.filters.step_size),
             "newClientOrderId": cid}
        if price is None:
            p["type"] = "MARKET"
        else:
            p.update(type="LIMIT", timeInForce="IOC", price=fmt(price, self.filters.tick_size))
        if reduce_only:
            p["reduceOnly"] = "true"
        self.journal("ORDER_SEND", cid=cid, kind=kind, params=p)
        o = self._submit(lambda: self.ex.new_order(**p), lambda: self.ex.query_order(self.symbol, cid),
                         resend=reduce_only)
        self.journal("ORDER_ACK", cid=cid, status=o.get("status"), executedQty=o.get("executedQty"),
                     avgPrice=o.get("avgPrice"))
        return o

    def _settle_order(self, cid: str, o: Optional[dict] = None) -> dict:
        """Poll until terminal; cancel what is left of a non-terminal order."""
        for attempt in range(self.query_retries + 2):
            if o is None or o.get("status") not in TERMINAL:
                if attempt:
                    self._wait(attempt - 1)
                o = self.ex.query_order(self.symbol, cid)
            if o.get("status") in TERMINAL:
                return o
        try:
            self.ex.cancel_order(self.symbol, cid)
            self.journal("ORDER_CANCEL_REMAINDER", cid=cid)
        except NotFound:
            pass
        return self.ex.query_order(self.symbol, cid)

    def _cancel_own_entry_orders(self, orders: list) -> None:
        for o in orders:
            cid = o.get("clientOrderId", "")
            if cid in self.st["owned_orders"] and not o.get("reduceOnly") and "-E-" in cid:
                try:
                    self.ex.cancel_order(self.symbol, cid)
                    self.journal("ENTRY_ORDER_CANCELED", cid=cid)
                except NotFound:
                    pass

    # -- protection -----------------------------------------------------------------
    def _stop_price(self) -> float:
        p = self.st["position"]
        return round_tick(p["entry_price"] - p["side"] * p["stop_distance"], self.filters.tick_size)

    def ensure_protection(self, algos: list) -> bool:
        p = self.st["position"]
        if not p:
            return True
        cid = p.get("stop_cid")
        if cid and any(a.get("clientAlgoId") == cid for a in algos):
            return True
        stop = self._stop_price()
        cid = self.new_cid("S")
        self.st["owned_algos"].append(cid)
        p["stop_cid"], p["stop_price"] = cid, stop
        self.save()
        params = {"symbol": self.symbol, "side": "SELL" if p["side"] > 0 else "BUY", "type": "STOP_MARKET",
                  "triggerPrice": fmt(stop, self.filters.tick_size), "closePosition": "true",
                  "workingType": "MARK_PRICE", "priceProtect": "false", "clientAlgoId": cid}
        self.journal("STOP_SEND", cid=cid, params=params)
        try:
            self._submit(lambda: self.ex.new_algo(**params), lambda: self.ex.query_algo(cid))
            for attempt in range(self.query_retries):
                if any(a.get("clientAlgoId") == cid and a.get("algoStatus", "NEW") == "NEW"
                       for a in self.ex.open_algo_orders(self.symbol)):
                    self.journal("STOP_VERIFIED", cid=cid, stop=stop)
                    return True
                self._wait(attempt)
            reason = "protective stop not visible on the exchange after placement"
        except ExchangeError as e:
            reason = f"protective stop failed: {type(e).__name__}: {e}"
        self.protection_failure(reason)
        return False

    def protection_failure(self, reason: str):
        self.alert("CRITICAL", f"{reason} -> entries halted, entry orders canceled, closing position")
        self.st["entries_halted"] = True
        self.st["halt_reason"] = "protection failure: " + reason
        self.save()
        try:
            self._cancel_own_entry_orders(self.ex.open_orders(self.symbol))
        except ExchangeError as e:
            self.alert("CRITICAL", f"could not list/cancel entry orders: {type(e).__name__}")
        self.close_position("protection failure")

    def close_position(self, reason: str) -> None:
        """reduceOnly market close of the exchange-side quantity (can never increase the position)."""
        try:
            amt = self._exchange_amt(self.ex.positions())
        except ExchangeError as e:
            self.alert("CRITICAL", f"close needed but exchange unreachable: {type(e).__name__}")
            return
        if not amt:
            return
        side = "SELL" if amt > 0 else "BUY"
        try:
            o = self._place_order("X", side, abs(amt), None, True, {"reason": reason})
            o = self._settle_order(o["clientOrderId"], o)
            self._apply_resolved(self.st["pending"], o)
        except ExchangeError as e:
            self.alert("CRITICAL", f"close order failed ({type(e).__name__}: {e}); will retry next cycle")
            if self.st.get("position"):
                self.st["position"]["exit_requested"] = reason

    def _exchange_amt(self, positions) -> float:
        for p in positions:
            if p["symbol"] == self.symbol and p.get("positionSide", "BOTH") == "BOTH":
                return float(p.get("positionAmt", 0))
        return 0.0

    # -- reconciliation ---------------------------------------------------------------
    def _apply_resolved(self, pend: dict, o: dict):
        filled = float(o.get("executedQty", 0) or 0)
        avg = float(o.get("avgPrice", 0) or 0)
        self.journal("FILL", cid=pend["cid"], kind=pend["kind"], status=o.get("status"),
                     executedQty=filled, avgPrice=avg, requested=pend["qty"])
        if pend["kind"] == "E" and filled > 0:
            side = 1 if pend["side"] == "BUY" else -1
            self.st["position"] = {"side": side, "qty": filled, "entry_price": avg,
                                   "stop_distance": pend["stop_distance"], "entry_cid": pend["cid"],
                                   "opened_at": self.clock(), "signal": pend.get("reason", "")}
        self.st["pending"] = None
        self.save()

    def resolve_pending(self) -> bool:
        pend = self.st["pending"]
        if not pend:
            return True
        try:
            o = self.ex.query_order(self.symbol, pend["cid"])
        except NotFound:
            if self.clock() - pend["t"] < 60_000:
                self.blocked.append("pending order not yet visible")
                return False
            self.journal("PENDING_NEVER_REACHED_EXCHANGE", cid=pend["cid"])
            if pend["kind"] == "E":   # remember it: a very late fill must still be recognised as ours
                self.st.setdefault("dropped", []).append(pend)
                self.st["dropped"] = self.st["dropped"][-20:]
            self.st["pending"] = None
            self.save()
            return True
        except ExchangeError as e:
            self.blocked.append(f"pending order status unknown ({type(e).__name__})")
            return False
        if o.get("status") not in TERMINAL:
            o = self._settle_order(pend["cid"], o)
        self._apply_resolved(pend, o)
        return True

    def _adopt_late_fill(self) -> None:
        for pend in list(self.st.get("dropped", [])):
            try:
                o = self.ex.query_order(self.symbol, pend["cid"])
            except NotFound:
                continue
            if float(o.get("executedQty", 0) or 0) > 0:
                self.alert("WARNING", f"late fill of abandoned entry {pend['cid']} adopted; placing stop")
                self.st["dropped"].remove(pend)
                if o.get("status") not in TERMINAL:
                    o = self._settle_order(pend["cid"], o)
                self._apply_resolved(pend, o)
                return

    def reconcile(self, positions, orders, algos) -> None:
        amt = self._exchange_amt(positions)
        if amt and not self.st["position"] and self.st.get("dropped"):
            self._adopt_late_fill()
        p = self.st["position"]
        if p and not amt:
            # stopped out, liquidated or closed by our exit
            stop_status = None
            if p.get("stop_cid"):
                try:
                    stop_status = self.ex.query_algo(p["stop_cid"]).get("algoStatus")
                except ExchangeError:
                    pass
            self.journal("POSITION_CLOSED", position=p, stop_status=stop_status)
            for a in algos:
                if a.get("clientAlgoId") in self.st["owned_algos"]:
                    try:
                        self.ex.cancel_algo(a["clientAlgoId"])
                        self.journal("STOP_CANCELED", cid=a["clientAlgoId"])
                    except NotFound:
                        pass
            self.st["position"] = None
            self.save()
        elif p and amt:
            if math.copysign(1, amt) != p["side"]:
                self.blocked.append("position side mismatch")
                self.alert("CRITICAL", f"exchange position {amt} has the opposite side of the bot's record")
            elif abs(abs(amt) - p["qty"]) > 1e-12:
                self.journal("POSITION_QTY_SYNC", local=p["qty"], exchange=abs(amt))
                p["qty"] = abs(amt)
                self.save()
        probs = self.ownership_problems(positions, orders, algos)
        if probs:
            self.blocked.extend(probs)
            if probs != self.st.get("last_ownership_alert"):
                self.alert("CRITICAL", "unowned/unverified exchange state, no new entries: " + "; ".join(probs))
                self.st["last_ownership_alert"] = probs

    # -- daily loss -------------------------------------------------------------------
    def check_daily_loss(self, positions, orders) -> None:
        now = self.clock()
        day = dt.datetime.fromtimestamp(now / 1000, dt.timezone.utc).strftime("%Y-%m-%d")
        unreal = sum(float(p.get("unRealizedProfit", 0)) for p in positions if p["symbol"] == self.symbol)
        if self.st["day"] != day:
            self.st["day"], self.st["unrealized_day_start"] = day, unreal
            self.save()
        midnight = int(dt.datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=dt.timezone.utc).timestamp() * 1000)
        rows = [r for r in self.ex.income(midnight) if r.get("symbol", self.symbol) == self.symbol]
        pnl = daily_pnl(rows, unreal, self.st["unrealized_day_start"])
        self.st["daily_pnl"] = round(pnl, 4)
        if pnl <= -self.limits.daily_max_loss and self.st["daily_halt_day"] != day:
            self.st["daily_halt_day"] = day
            self.save()
            self.alert("CRITICAL", f"daily loss {pnl:.2f} reached limit {self.limits.daily_max_loss}; "
                                   f"new entries stopped for {day}, entry orders canceled, stops kept")
            self._cancel_own_entry_orders(orders)
        if self.st["daily_halt_day"] == day:
            self.blocked.append(f"daily loss limit reached ({pnl:.2f})")

    # -- control commands -------------------------------------------------------------
    def apply_control(self) -> None:
        ctl = self.store.read_control()
        if not ctl:
            return
        if ctl.get("halt_entries"):
            self.st["entries_halted"], self.st["halt_reason"] = True, "manual halt-entries command"
            self.journal("CONTROL_HALT_ENTRIES")
        if ctl.get("resume_entries"):
            self.st["entries_halted"], self.st["halt_reason"] = False, ""
            self.journal("CONTROL_RESUME_ENTRIES")
        if ctl.get("close_all"):
            self.st["entries_halted"], self.st["halt_reason"] = True, "close-all command"
            self.journal("CONTROL_CLOSE_ALL")
            try:
                self._cancel_own_entry_orders(self.ex.open_orders(self.symbol))
            except ExchangeError:
                pass
            self.close_position("close-all command")
        self.save()
        self.store.write_control({})

    # -- main cycle -----------------------------------------------------------------------
    def step(self) -> dict:
        self.blocked = []
        if self.st["entries_halted"]:
            self.blocked.append(self.st["halt_reason"] or "entries halted")
        try:
            if self.filters is None:
                self.load_filters()
            self.apply_control()
            server_time = self.ex.server_time()
            if not self.resolve_pending():
                self.save()
                return self._status("uncertain")
            positions = self.ex.positions()
            orders = self.ex.open_orders()
            algos = self.ex.open_algo_orders()
            kl = self.ex.klines(self.symbol, self.interval, self.kline_limit)
        except ExchangeError as e:
            self.failures += 1
            if self.failures >= self.down_alert_after:
                self.alert("CRITICAL", f"exchange unreachable for {self.failures} cycles ({type(e).__name__}); "
                                       f"no new entries; exchange-side stop remains the protection")
            return self._status("exchange_down")
        if self.failures:
            self.journal("EXCHANGE_RECOVERED", failed_cycles=self.failures)
        self.failures = 0
        try:
            self.reconcile(positions, orders, algos)
            if self.st["position"]:
                if self.st["position"].get("exit_requested"):
                    self.close_position(self.st["position"]["exit_requested"])
                elif not self.ensure_protection(algos):
                    return self._status("protection_failure")
            self.check_daily_loss(positions, orders)
            fresh, why = self._fresh(kl, server_time)
            if not fresh:
                self.blocked.append(why)
            self.on_bars(kl, server_time, fresh)
        except UnknownStatus as e:
            self.blocked.append(f"unknown order status: {e}")
            self.alert("CRITICAL", f"order status unknown ({e}); no new entries until reconciled")
        except ExchangeError as e:
            self.failures += 1
            self.alert("WARNING", f"exchange error during cycle: {type(e).__name__}: {e}")
        self.save()
        return self._status("ok")

    def on_bars(self, kl: list, server_time: int, fresh: bool) -> None:
        closed = [k for k in kl if int(k[6]) < server_time]
        if not closed or int(closed[-1][0]) <= self.st["last_bar"]:
            return
        last = closed[-1]
        if not self.st["last_bar"]:
            # first start: never trade a bar that closed before the bot was started
            self.st["last_bar"] = int(last[0])
            self.journal("WARM_START", bar_open=int(last[0]))
            self.save()
            return
        H = [float(k[2]) for k in closed]
        L = [float(k[3]) for k in closed]
        C = [float(k[4]) for k in closed]
        strat = self.strategy
        flow_extra = {}
        if self.orderflow_cfg is not None:
            from .data import Bar
            from .orderflow import OrderFlowDonchian, compute_flow_from_raw_klines
            bars = [Bar(int(k[0]), float(k[1]), float(k[2]), float(k[3]), float(k[4]), float(k[5]), int(k[6]))
                    for k in closed]
            flow = compute_flow_from_raw_klines(closed)
            strat = OrderFlowDonchian(self.params, bars, [], flow, trend_ema=self.trend_ema,
                                      long_only=self.long_only, **self.orderflow_cfg)
            dr = flow.delta_ratio[-1] if flow.delta_ratio else None
            c24 = flow.cvd_24h[-1] if flow.cvd_24h else None
            flow_extra = {
                "bar_delta_ratio": round(dr, 4) if dr is not None else None,
                "cvd_24h": round(c24, 2) if c24 is not None else None,
            }
        elif self.trend_ema or self.long_only:
            from .data import Bar
            from .variants import FilteredDonchian
            bars = [Bar(int(k[0]), float(k[1]), float(k[2]), float(k[3]), float(k[4]), float(k[5]), int(k[6]))
                    for k in closed]
            strat = FilteredDonchian(self.params, bars, [], trend_ema=self.trend_ema, long_only=self.long_only)
        atr = strat.precompute(H, L, C)
        t = len(closed) - 1
        p = self.st["position"]
        sig = strat.decide(H, L, C, t, p["side"] if p else 0, atr[t])
        if research_filter_applies(self.orderflow_cfg):
            sig = apply_research_filters(
                sig, symbol=self.symbol, interval=self.interval, closed_klines=closed,
                atr=float(atr[t]) if atr[t] is not None else 0.0,
            )
        self.st["last_bar"] = int(last[0])
        late = server_time - int(last[6]) > self.max_delay
        self.journal("SIGNAL", bar_open=int(last[0]), close=C[t], action=sig.action, side=sig.side,
                     reason=sig.reason, late=late, **flow_extra)
        if sig.action == "EXIT" and p:
            self.st["position"]["exit_requested"] = "signal exit: " + sig.reason
            self.save()
            self.close_position("signal exit: " + sig.reason)
        elif sig.action == "ENTER" and not p:
            if late:
                self.blocked.append("signal too old")
            if not fresh:
                self.blocked.append("data not fresh")
            if self.st["pending"]:
                self.blocked.append("order in flight")
            if self.blocked:
                self.journal("ENTRY_BLOCKED", reasons=self.blocked)
                return
            self.enter(sig, C[t])
        self.save()

    def enter(self, sig, ref_price: float) -> None:
        if (
            not math.isfinite(ref_price)
            or ref_price <= 0.0
            or not math.isfinite(sig.stop_distance)
            or sig.stop_distance <= 0.0
            or (sig.stop_distance / ref_price) > 0.50
        ):
            self.journal("RISK_DECISION", ok=False, qty=0.0,
                         reason="fat-finger circuit breaker: invalid price or stop > 50%")
            return
        acct = self.ex.account()
        avail = self._available(acct)
        d = size_position(ref_price, sig.stop_distance, avail, self.limits, self.filters, self.cost_rate)
        self.journal("RISK_DECISION", ok=d.ok, qty=d.qty, reason=d.reason, budget=round(d.risk_budget, 4),
                     est_risk=round(d.est_risk, 4), notional=round(d.notional, 2), available=avail)
        if not d.ok:
            return
        side = "BUY" if sig.side > 0 else "SELL"
        limit = round_tick(ref_price * (1 + sig.side * self.max_slip), self.filters.tick_size)
        o = self._place_order("E", side, d.qty, limit, False,
                              {"stop_distance": sig.stop_distance, "reason": sig.reason})
        o = self._settle_order(o["clientOrderId"], o)
        self._apply_resolved(self.st["pending"], o)
        if self.st["position"]:
            if float(o.get("executedQty", 0)) < d.qty:
                self.journal("PARTIAL_ENTRY", filled=o.get("executedQty"), requested=d.qty)
            self.ensure_protection(self.ex.open_algo_orders(self.symbol))

    def _status(self, phase: str) -> dict:
        return {"phase": phase, "position": self.st["position"], "pending": self.st["pending"],
                "blocked": list(self.blocked), "daily_pnl": self.st.get("daily_pnl"),
                "entries_halted": self.st["entries_halted"], "alerts": self.alerts[-5:]}
