"""TFBot-FuturesV3-Paper: verified OOS winner (4h v3 + BTC/ETH/SOL + Half-Kelly compounding).

Paper mode only (no real orders, LIVE_TRADING_ENABLED=false), isolated in state_v3/.
"""
import json
import logging
import os
import sys
import time
import traceback
from pathlib import Path

BASE = Path(__file__).resolve().parent
os.chdir(BASE)
sys.path.insert(0, str(BASE / ".venv" / "Lib" / "site-packages"))
sys.path.insert(0, str(BASE))

state_dir = BASE / "state_v3"
state_dir.mkdir(exist_ok=True)
from tfbot.hardening import InstanceLock, make_rotating_handler, open_bounded_console_log, verify_startup_integrity
log_fh = open_bounded_console_log(str(state_dir / "tfbot_paper_console.log"))
if sys.stdout is None:
    sys.stdout = log_fh
if sys.stderr is None:
    sys.stderr = log_fh

print(f"[launcher] starting v3-4h-portfolio paper pid={os.getpid()} ts={time.strftime('%Y-%m-%d %H:%M:%S')}", flush=True)
verify_startup_integrity(str(BASE), strict=False)

os.environ["LIVE_TRADING_ENABLED"] = "false"

from tfbot import research
from tfbot.cli import PaperExchange
from tfbot.engine import Engine, StateStore
from tfbot.exchange import LIVE_URL, ExchangeError, PublicMarketData
from tfbot.risk import RiskLimits
from tfbot.strategy import StrategyParams

SYMBOLS = ("BTCUSDT", "ETHUSDT", "SOLUSDT")
INTERVAL = "4h"
PARAMS = StrategyParams(entry_len=24, stop_atr_mult=2.0, atr_len=14)
TREND_EMA = 100
ORDERFLOW_CFG = {"min_bar_delta_ratio": 0.05}
TOTAL_PAPER_BALANCE = 10_000.0
SLEEVE_BALANCE = round(TOTAL_PAPER_BALANCE / len(SYMBOLS), 2)
LIMITS = RiskLimits(
    max_capital=1_000_000.0,       # geometric compounding enabled
    risk_per_trade=0.025,          # dev-fitted Half-Kelly (capped 2.5% per sleeve = ~0.83% portfolio risk)
    max_position_notional=1_000_000.0,
    max_leverage=3.0,
    daily_max_loss=333.33,
)
POLL_SECONDS = 30.0


def setup_log():
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s")
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    root.handlers.clear()
    for h in (logging.StreamHandler(sys.stdout),
              make_rotating_handler(str(state_dir / "tfbot_paper.log"))):
        h.setFormatter(fmt)
        root.addHandler(h)


def build_sleeves():
    url = os.environ.get("TFB_MARKET_DATA_URL", LIVE_URL)
    pub = PublicMarketData(url)
    sleeves = []
    for sym in SYMBOLS:
        ex = PaperExchange(
            pub, sym, INTERVAL, SLEEVE_BALANCE,
            research.COSTS.taker_fee,
            research.COSTS.slippage + research.COSTS.half_spread,
        )
        ex.refresh_price()
        ex.leverage = 1
        eng = Engine(
            ex, "paper", sym, INTERVAL, PARAMS, LIMITS,
            StateStore(str(state_dir), "paper", sym),
            research.COSTS.total_rate,
            assumed_taker_fee=research.COSTS.taker_fee,
            trend_ema=TREND_EMA,
            orderflow_cfg=ORDERFLOW_CFG,
        )
        rep = eng.startup_check()
        if not rep.ok:
            raise RuntimeError(f"startup_check failed for {sym}: {rep.errors}")
        for w in rep.warnings:
            logging.warning("[%s] %s", sym, w)
        eng.prepare()
        sleeves.append((sym, ex, eng))
    return sleeves


if __name__ == "__main__":
    try:
        setup_log()
        with InstanceLock(str(state_dir / "v3_portfolio.lock")):
            sleeves = build_sleeves()
            logging.info("v3 portfolio paper started: symbols=%s interval=%s risk_per_sleeve=2.5%%",
                         SYMBOLS, INTERVAL)
            while True:
                for sym, ex, eng in sleeves:
                    try:
                        ex.refresh_price()
                    except ExchangeError:
                        pass
                    try:
                        st = eng.step()
                        logging.info("cycle %s %s", sym, json.dumps(st, default=str))
                    except Exception as exc:
                        logging.exception("cycle %s failed: %s", sym, exc)
                time.sleep(POLL_SECONDS)
    except BaseException:
        traceback.print_exc()
        log_fh.flush()
        raise
