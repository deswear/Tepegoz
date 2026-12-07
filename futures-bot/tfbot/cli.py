"""Command line: python -m tfbot <command> [--mode paper|testnet|live]"""
from __future__ import annotations

import argparse
from contextlib import nullcontext
import json
import logging
import os
import sys
import time

from . import research
from .config import from_env, load_dotenv
from .engine import Engine, StateStore
from .exchange import BinanceFutures, ExchangeError, PublicMarketData
from .hardening import InstanceLock, audit_security, build_integrity_manifest, make_rotating_handler
from .sim import SimExchange
from .strategy import StrategyParams
from .vault import seal_env_file


class Redact(logging.Filter):
    def __init__(self, secrets):
        super().__init__()
        self.secrets = [s for s in secrets if s and len(s) >= 8]

    def filter(self, record):
        msg = record.getMessage()
        for s in self.secrets:
            msg = msg.replace(s, "***")
        record.msg, record.args = msg, ()
        return True


def setup_logging(s):
    os.makedirs(s.state_dir, exist_ok=True)
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s")
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    root.handlers.clear()
    red = Redact([s.api_key, s.api_secret])
    for h in (logging.StreamHandler(sys.stdout),
              make_rotating_handler(os.path.join(s.state_dir, f"tfbot_{s.mode}.log"))):
        h.setFormatter(fmt)
        h.addFilter(red)
        root.addHandler(h)


class PaperExchange(SimExchange):
    """Simulated account + live public market data (no keys, no real orders)."""

    def __init__(self, public: PublicMarketData, symbol: str, interval: str, balance: float, fee: float, slip: float):
        self.public = public
        self.interval = interval
        info = public.exchange_info_symbol(symbol)
        super().__init__(info, balance, fee, slip, clock=lambda: int(time.time() * 1000))

    def server_time(self):
        return self.public.server_time()

    def klines(self, symbol, interval, limit=1000):
        return self.public.klines(symbol, interval, limit)

    def refresh_price(self):
        self.set_price(self.public.mark_price(self.symbol))


def strategy_version() -> str:
    v = os.environ.get("TFB_STRATEGY", "v1").strip().lower()
    if v not in ("v1", "v2", "v3"):
        raise SystemExit("TFB_STRATEGY must be v1, v2, or v3")
    return v


def frozen_params(s) -> StrategyParams:
    names = {"v1": "frozen.json", "v2": "candidate_v2.json", "v3": "candidate_v3.json"}
    name = names[strategy_version()]
    with open(os.path.join(s.artifacts_dir, name), encoding="utf-8") as fh:
        return StrategyParams(**json.load(fh)["params"])


def build_engine(s, ex):
    from .variants import EMA_LEN_HOURS
    ver = strategy_version()
    if ver == "v3":
        with open(os.path.join(s.artifacts_dir, "candidate_v3.json"), encoding="utf-8") as fh:
            doc = json.load(fh)
        params = StrategyParams(**doc["params"])
        trend_ema = doc.get("trend_ema", EMA_LEN_HOURS)
        orderflow_cfg = doc.get("orderflow_cfg", {})
    else:
        params = frozen_params(s)
        trend_ema = EMA_LEN_HOURS if ver == "v2" else None
        orderflow_cfg = None
    return Engine(ex, s.mode, s.symbol, s.interval, params, s.limits,
                  StateStore(s.state_dir, s.mode, s.symbol), research.COSTS.total_rate,
                  max_entry_slippage=s.max_entry_slippage, max_signal_delay_ms=s.max_signal_delay_ms,
                  down_alert_after=s.down_alert_after, assumed_taker_fee=research.COSTS.taker_fee,
                  trend_ema=trend_ema,
                  long_only=os.environ.get("TFB_LONG_ONLY", "").strip().lower() == "true",
                  orderflow_cfg=orderflow_cfg)


def make_exchange(s):
    if s.mode == "paper":
        sim = PaperExchange(PublicMarketData(s.base_url), s.symbol, s.interval, s.paper_balance,
                            research.COSTS.taker_fee, research.COSTS.slippage + research.COSTS.half_spread)
        sim.refresh_price()
        sim.leverage = 1
        return sim
    ex = BinanceFutures(s.base_url, s.api_key, s.api_secret)
    ex.sync_time()
    return ex


def preflight(s, args) -> list[str]:
    """Reasons that forbid starting the trading loop (empty = allowed)."""
    errs = []
    if s.limits is None:
        errs.append("risk limits missing/invalid: " + "; ".join(s.limit_errors) +
                    " (set MAX_CAPITAL_USDT, MAX_RISK_PER_TRADE_PCT, MAX_POSITION_NOTIONAL_USDT, MAX_LEVERAGE, DAILY_MAX_LOSS_USDT)")
    if s.mode in ("testnet", "live") and not (s.api_key and s.api_secret):
        errs.append(f"{s.mode} API key/secret env vars not set")
    if s.mode == "live":
        if args.mode != "live":
            errs.append("live mode must be selected explicitly with --mode live")
        if not s.live_trading_enabled:
            errs.append("LIVE_TRADING_ENABLED is not true")
        ver = strategy_version()
        if ver == "v3":
            from .orderflow_research import candidate_v3_gate
            ok, reasons, _ = candidate_v3_gate(s.artifacts_dir, s.symbol, s.interval)
        elif ver == "v2":
            from .variants import candidate_gate
            ok, reasons, _ = candidate_gate(s.artifacts_dir, s.symbol, s.interval)
        else:
            ok, reasons, _ = research.live_gate(s.artifacts_dir, s.symbol, s.interval)
        accept = os.environ.get("TFB_ACCEPT_UNVERIFIED", "").strip().lower() == "true"
        if not ok and accept and s.limits is not None and s.limits.risk_per_trade <= 0.01:
            # The owner's explicit choice: the strategy has no out-of-sample proof yet.
            msg = "research gate NOT passed, running live by TFB_ACCEPT_UNVERIFIED=true: " + "; ".join(reasons)
            logging.warning(msg)
            print("UYARI: " + msg)
        elif not ok:
            errs.extend("research gate: " + r for r in reasons)
            if accept:
                errs.append("TFB_ACCEPT_UNVERIFIED requires MAX_RISK_PER_TRADE_PCT <= 1")
    return errs


def cmd_backtest(s, args):
    os.makedirs(s.artifacts_dir, exist_ok=True)
    if not os.path.exists(os.path.join(s.artifacts_dir, "frozen.json")):
        research.freeze(args.cache, s.artifacts_dir)
    if not os.path.exists(os.path.join(s.artifacts_dir, "final_report.json")):
        research.final(args.cache, s.artifacts_dir)
    fz = json.load(open(os.path.join(s.artifacts_dir, "frozen.json"), encoding="utf-8"))
    rp = json.load(open(os.path.join(s.artifacts_dir, "final_report.json"), encoding="utf-8"))
    print(json.dumps({"params": fz["params"], "walk_forward_oos": fz["walk_forward"]["combined_oos"],
                      "final": rp["final_metrics"], "buy_and_hold": rp["buy_and_hold"],
                      "checks": rp["checks"], "passed": rp["passed"]}, indent=2))
    ok, reasons, _ = research.live_gate(s.artifacts_dir, s.symbol, s.interval)
    print("LIVE GATE:", "OPEN" if ok else "BLOCKED -> " + "; ".join(reasons))
    return 0


def cmd_check(s, args):
    errs = preflight(s, args)
    if s.limits is None:
        print("PREFLIGHT:", errs)
        return 2
    ex = make_exchange(s)
    eng = build_engine(s, ex)
    rep = eng.startup_check()
    print(json.dumps({"ok": rep.ok and not errs, "errors": errs + rep.errors, "warnings": rep.warnings,
                      "info": rep.info}, indent=2, default=str))
    return 0 if rep.ok and not errs else 2


def cmd_run(s, args):
    errs = preflight(s, args)
    if errs:
        print("REFUSED:\n  " + "\n  ".join(errs))
        return 2
    ex = make_exchange(s)
    eng = build_engine(s, ex)
    rep = eng.startup_check()
    if not rep.ok:
        print("STARTUP CHECK FAILED (no orders sent):\n  " + "\n  ".join(rep.errors))
        return 2
    for w in rep.warnings:
        logging.warning(w)
    if s.mode == "live":
        logging.warning("LIVE MODE: real orders will be sent when a valid signal appears.")
    eng.prepare()
    lock = nullcontext() if args.once else InstanceLock(os.path.join(s.state_dir, f"{s.mode}_{s.symbol}.lock"))
    with lock:
        while True:
            if isinstance(ex, PaperExchange):
                try:
                    ex.refresh_price()
                except ExchangeError:
                    pass
            st = eng.step()
            logging.info("cycle %s", json.dumps(st, default=str))
            if args.once:
                return 0
            time.sleep(s.poll_seconds)


def cmd_control(s, args, key):
    store = StateStore(s.state_dir, s.mode, s.symbol)
    ctl = store.read_control()
    ctl[key] = True
    store.write_control(ctl)
    print(f"{key} queued for the running {s.mode} bot ({store.control_path}).")
    if key == "close_all" and args.now:
        if not args.yes:
            print("--now needs --yes (closes the position immediately from this process).")
            return 2
        if s.limits is None:
            print("risk limits must be set")
            return 2
        eng = build_engine(s, make_exchange(s))
        eng.load_filters()
        eng.apply_control()
        print(json.dumps(eng._status("close-all"), indent=2, default=str))
    return 0


def cmd_status(s, args):
    store = StateStore(s.state_dir, s.mode, s.symbol)
    print(json.dumps({"state": store.load(), "control": store.read_control()}, indent=2, default=str))
    return 0


def cmd_drill(s, args):
    """Testnet only: force a protective-stop failure and verify the close flow."""
    if s.mode != "testnet":
        print("drill runs on testnet only")
        return 2
    errs = preflight(s, args)
    if errs:
        print("REFUSED:\n  " + "\n  ".join(errs))
        return 2
    ex = BinanceFutures(s.base_url, s.api_key, s.api_secret)
    ex.sync_time()
    eng = build_engine(s, ex)
    rep = eng.startup_check()
    if not rep.ok:
        print("STARTUP CHECK FAILED:", rep.errors)
        return 2
    eng.prepare()
    mark = ex.mark_price(s.symbol)
    orig = ex.new_algo

    def bad_algo(**p):   # stop on the wrong side of the market -> exchange rejects (-2021)
        p["triggerPrice"] = str(round(mark * 1.05, 1)) if p["side"] == "SELL" else str(round(mark * 0.95, 1))
        return orig(**p)
    ex.new_algo = bad_algo

    class Sig:
        side, stop_distance, reason = 1, mark * 0.02, "drill"
    eng.enter(Sig, mark)
    amt = eng._exchange_amt(ex.positions())
    result = {"alerts": eng.alerts, "position_after": amt, "entries_halted": eng.st["entries_halted"],
              "PASS": amt == 0 and eng.st["entries_halted"]}
    print(json.dumps(result, indent=2, default=str))
    return 0 if result["PASS"] else 1


def cmd_variants(s, args):
    from . import variants
    out = variants.run(args.cache, os.path.join(s.artifacts_dir, "variants_wf.json"))
    for n, r in out["results"].items():
        m = r["wf_oos"]
        print(f"{n:22s} trades={m['trades']} net={m['net_return_pct']}% PF={m['profit_factor']} "
              f"DD={m['max_drawdown_pct']}% 2x-cost net={r['wf_oos_2x_cost']['net_return_pct']}% candidate={r['candidate']}")
    return 0


def cmd_forward(s, args):
    from . import variants
    import datetime as dt
    end = args.data_end or dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-01")
    print(json.dumps(variants.forward_eval(args.cache, s.artifacts_dir, end), indent=2))
    return 0


def cmd_orderflow_variants(s, args):
    from . import orderflow_research
    out = orderflow_research.run(args.cache, os.path.join(s.artifacts_dir, "orderflow_wf.json"))
    for n, r in out["results"].items():
        m = r["wf_oos"]
        print(f"{n:22s} trades={m['trades']} net={m['net_return_pct']}% PF={m['profit_factor']} "
              f"DD={m['max_drawdown_pct']}% 2x-cost net={r['wf_oos_2x_cost']['net_return_pct']}% candidate={r['candidate']}")
    return 0


def cmd_orderflow_freeze(s, args):
    from . import orderflow_research
    print(json.dumps(orderflow_research.freeze_v3(args.cache, s.artifacts_dir), indent=2))
    return 0


def cmd_profit_study(s, args):
    from . import profit_formula
    st = profit_formula.run_study(args.cache, s.artifacts_dir)
    print("== LEVER 1: SIZING & KELLY ==")
    for n, r in st["lever1_sizing"]["variants"].items():
        m, m2 = r["wf_oos"], r["wf_oos_2x_cost"]
        print(f"  {n:24s} risk={r['risk_per_trade_pct']:5.2f}% trades={m['trades']} net={m['net_return_pct']:7.2f}% PF={m['profit_factor']} DD={m['max_drawdown_pct']}% 2x={m2['net_return_pct']}%")
    print("== LEVER 2: EXITS & TIMEFRAME ==")
    for n, r in st["lever2_exits_and_tf"].items():
        m, m2 = r["wf_oos"], r["wf_oos_2x_cost"]
        print(f"  {n:24s} iv={r['interval']} trades={m['trades']} net={m['net_return_pct']:7.2f}% PF={m['profit_factor']} DD={m['max_drawdown_pct']}% 2x={m2['net_return_pct']}%")
    print("== LEVER 3: MULTI-ASSET PORTFOLIO ==")
    for n, r in st["lever3_portfolio"]["portfolios"].items():
        m, m2 = r["wf_oos"], r["wf_oos_2x_cost"]
        print(f"  {n:32s} risk={r['risk_per_trade_pct']:5.2f}% trades={m['trades']} net={m['net_return_pct']:7.2f}% PF={m['profit_factor']} DD={m['max_drawdown_pct']}% 2x={m2['net_return_pct']}%")
    print("== LEVER 4: 4H + PORTFOLIO + KELLY ==")
    for n, r in st.get("lever4_4h_kelly_portfolio", {}).get("variants", {}).items():
        m, m2 = r["wf_oos"], r["wf_oos_2x_cost"]
        print(f"  {n:32s} risk={r['risk_per_trade_pct']:5.2f}% trades={m['trades']} net={m['net_return_pct']:7.2f}% PF={m['profit_factor']} DD={m['max_drawdown_pct']}% 2x={m2['net_return_pct']}%")
    print("RECOMMENDED:", json.dumps(st["recommended_paper_config"], indent=2))
    return 0


def cmd_seal_env(args):
    res = seal_env_file(args.env_file)
    print(json.dumps(res, indent=2))
    return 0


def cmd_build_manifest(s, args):
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out = os.path.join(s.artifacts_dir, "integrity_manifest.json")
    doc = build_integrity_manifest(root, out)
    print(json.dumps({"manifest": out, "files": len(doc["files"])}, indent=2))
    return 0


def cmd_audit(s, args):
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    rep = audit_security(root, args.env_file, os.path.join(s.artifacts_dir, "integrity_manifest.json"))
    print(json.dumps(rep, indent=2))
    return 0 if rep["ok"] else 2


def spot_preflight(mode: str, args) -> list[str]:
    errs = []
    budget = float(os.environ.get("SPOT_BUDGET_USDT", "0") or 0)
    if budget <= 0:
        errs.append("SPOT_BUDGET_USDT must be set (USDT the bot may use)")
    if mode == "live":
        if args.mode != "live":
            errs.append("live mode must be selected explicitly with --mode live")
        if os.environ.get("LIVE_TRADING_ENABLED", "").strip().lower() != "true":
            errs.append("LIVE_TRADING_ENABLED is not true")
        if os.environ.get("TFB_ACCEPT_UNVERIFIED", "").strip().lower() != "true":
            errs.append("TFB_ACCEPT_UNVERIFIED is not true (this rule has no out-of-sample proof)")
        if not (os.environ.get("BINANCE_LIVE_API_KEY") and os.environ.get("BINANCE_LIVE_API_SECRET")):
            errs.append("BINANCE_LIVE_API_KEY / BINANCE_LIVE_API_SECRET not set")
    return errs


def cmd_spot(args):
    from . import spot
    mode = args.mode or "paper"
    if mode == "testnet":
        print("spot: use --mode paper or --mode live")
        return 2
    state_dir = os.environ.get("TFB_STATE_DIR", "state")
    os.makedirs(state_dir, exist_ok=True)
    red = Redact([os.environ.get("BINANCE_LIVE_API_KEY", ""), os.environ.get("BINANCE_LIVE_API_SECRET", "")])
    handlers = [make_rotating_handler(os.path.join(state_dir, f"spot_{mode}.log")),
                logging.StreamHandler()]
    for h in handlers:
        h.addFilter(red)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s",
                        handlers=handlers, force=True)
    path = os.path.join(state_dir, f"spot_{mode}.json")
    if args.command == "spot-resume":
        if os.path.exists(path):
            st = json.load(open(path, encoding="utf-8"))
            st["halted"], st["pending"] = False, None
            json.dump(st, open(path, "w", encoding="utf-8"), indent=1)
        print("spot bot resumed")
        return 0
    errs = spot_preflight(mode, args)
    if errs:
        print("REFUSING TO START:\n  - " + "\n  - ".join(errs))
        return 2
    budget = float(os.environ["SPOT_BUDGET_USDT"])
    loss = float(os.environ.get("SPOT_MONTHLY_MAX_LOSS_PCT", "10") or 10)
    if mode == "live":
        ex = spot.SpotAPI(spot.LIVE_URL, os.environ["BINANCE_LIVE_API_KEY"], os.environ["BINANCE_LIVE_API_SECRET"])
        ex.time_offset = ex.server_time() - int(time.time() * 1000)
        if not os.path.exists(path) and ex.balances().get("USDT", 0.0) < budget:
            print("REFUSING TO START: spot wallet has less free USDT than SPOT_BUDGET_USDT (transfer from futures first)")
            return 2
        print("UYARI: spot bot CANLI, dogrulanmamis kural, butce %.2f USDT" % budget)
    else:
        ex = spot.PaperSpot(spot.SpotAPI(os.environ.get("TFB_SPOT_DATA_URL", spot.PUBLIC_URL)), budget)
    bot = spot.SpotBot(ex, path, budget, loss)
    if mode == "paper":
        ex.bal = {"USDT": bot.st["cash"], "BTC": bot.st["btc"]}
    lock = nullcontext() if args.once else InstanceLock(os.path.join(state_dir, f"spot_{mode}.lock"))
    with lock:
        spot.run_loop(bot, once=args.once)
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(prog="tfbot")
    ap.add_argument("command", choices=["backtest", "check", "run", "halt-entries", "resume-entries",
                                        "close-all", "status", "testnet-drill", "variants", "forward-eval",
                                        "orderflow-variants", "orderflow-freeze", "profit-study",
                                        "seal-env", "build-manifest", "audit", "spot", "spot-resume"])
    ap.add_argument("--mode", choices=["paper", "testnet", "live"], default=None)
    ap.add_argument("--once", action="store_true", help="run a single cycle")
    ap.add_argument("--now", action="store_true", help="close-all: execute immediately from this process")
    ap.add_argument("--yes", action="store_true")
    ap.add_argument("--cache", default="data_cache")
    ap.add_argument("--env-file", default=".env")
    ap.add_argument("--data-end", default=None, help="forward-eval: first day after the last full month (YYYY-MM-01)")
    args = ap.parse_args(argv)
    if args.command == "seal-env":
        return cmd_seal_env(args)
    load_dotenv(args.env_file)
    if args.command in ("spot", "spot-resume"):
        return cmd_spot(args)
    backtest_cmds = ("backtest", "variants", "forward-eval", "orderflow-variants", "orderflow-freeze",
                     "profit-study", "build-manifest", "audit")
    mode = "backtest" if args.command in backtest_cmds else (args.mode or ("paper" if os.environ.get("TFB_MODE", "paper") == "live" else None))
    s = from_env(mode)
    setup_logging(s)
    return {"backtest": cmd_backtest, "check": cmd_check, "run": cmd_run, "status": cmd_status,
            "testnet-drill": cmd_drill, "variants": cmd_variants, "forward-eval": cmd_forward,
            "orderflow-variants": cmd_orderflow_variants, "orderflow-freeze": cmd_orderflow_freeze,
            "profit-study": cmd_profit_study, "build-manifest": cmd_build_manifest, "audit": cmd_audit,
            "halt-entries": lambda s, a: cmd_control(s, a, "halt_entries"),
            "resume-entries": lambda s, a: cmd_control(s, a, "resume_entries"),
            "close-all": lambda s, a: cmd_control(s, a, "close_all")}[args.command](s, args)
