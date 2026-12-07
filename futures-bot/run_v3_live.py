"""TFBot-FuturesV3-Live: ETHUSDT + SOLUSDT 4h v3 portfolio (ISOLATED, 3x max, Half-Kelly 2.5%).

Strictly enforces signed integrity manifest, Windows DPAPI unsealing in memory,
single-instance OS lock, log secret redaction, and pre-trade startup checks.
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

from tfbot.hardening import InstanceLock, make_rotating_handler, open_bounded_console_log, verify_startup_integrity

state_dir = BASE / "state_v3_live"
state_dir.mkdir(exist_ok=True)
log_fh = open_bounded_console_log(str(state_dir / "tfbot_live_console.log"))
if sys.stdout is None:
    sys.stdout = log_fh
if sys.stderr is None:
    sys.stderr = log_fh

print(f"[launcher] starting v3-4h-live pid={os.getpid()} ts={time.strftime('%Y-%m-%d %H:%M:%S')}", flush=True)
verify_startup_integrity(str(BASE), strict=True)

from tfbot import research
from tfbot.cli import Redact
from tfbot.config import load_dotenv
from tfbot.engine import Engine, StateStore
from tfbot.exchange import LIVE_URL, BinanceFutures, ExchangeError
from tfbot.risk import RiskLimits
from tfbot.strategy import StrategyParams

SYMBOLS = ("ETHUSDT", "SOLUSDT")
INTERVAL = "4h"
PARAMS = StrategyParams(entry_len=24, stop_atr_mult=2.0, atr_len=14)
TREND_EMA = 100
ORDERFLOW_CFG = {"min_bar_delta_ratio": 0.05}
RISK_PER_TRADE = 0.025
MAX_LEVERAGE = 3.0
DAILY_MAX_LOSS_PER_SLEEVE = 7.50
POLL_SECONDS = 30.0


def _wallet_usdt(acct: dict) -> float:
    for a in acct.get("assets", []):
        if a.get("asset") == "USDT":
            wb = float(a.get("walletBalance", 0) or 0)
            if wb > 0:
                return wb
    return float(acct.get("totalWalletBalance", acct.get("availableBalance", 0)) or 0)


def _sleeve_limits(wallet_usdt: float) -> RiskLimits:
    sleeve_cap = max(10.0, round(wallet_usdt / len(SYMBOLS), 2))
    return RiskLimits(
        max_capital=sleeve_cap,
        risk_per_trade=RISK_PER_TRADE,
        max_position_notional=round(sleeve_cap * MAX_LEVERAGE, 2),
        max_leverage=MAX_LEVERAGE,
        daily_max_loss=DAILY_MAX_LOSS_PER_SLEEVE,
    )


def _setup_logging(secrets_list: list[str]) -> None:
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s")
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    root.handlers.clear()
    red = Redact(secrets_list)
    for h in (logging.StreamHandler(sys.stdout),
              make_rotating_handler(str(state_dir / "tfbot_live.log"))):
        h.setFormatter(fmt)
        h.addFilter(red)
        root.addHandler(h)


def main() -> int:
    load_dotenv(str(BASE / ".env"))
    if os.environ.get("LIVE_TRADING_ENABLED", "").strip().lower() != "true":
        print("REFUSED: LIVE_TRADING_ENABLED is not true", flush=True)
        return 2
    api_key = os.environ.get("BINANCE_LIVE_API_KEY", "")
    api_secret = os.environ.get("BINANCE_LIVE_API_SECRET", "")
    if not api_key or not api_secret:
        print("REFUSED: BINANCE_LIVE_API_KEY / BINANCE_LIVE_API_SECRET missing", flush=True)
        return 2

    _setup_logging([api_key, api_secret])

    with InstanceLock(str(state_dir / "v3_live.lock")):
        ex = BinanceFutures(LIVE_URL, api_key, api_secret)
        ex.sync_time()
        wallet = _wallet_usdt(ex.account())
        if wallet <= 0:
            logging.error("REFUSED: Futures USDT wallet is %.4f", wallet)
            return 2
        limits = _sleeve_limits(wallet)

        sleeves: list[tuple[str, Engine]] = []
        allowed = set(SYMBOLS)
        for sym in SYMBOLS:
            eng = Engine(
                ex, "live", sym, INTERVAL, PARAMS, limits,
                StateStore(str(state_dir), "live", sym),
                research.COSTS.total_rate,
                assumed_taker_fee=research.COSTS.taker_fee,
                require_isolated=True,
                trend_ema=TREND_EMA,
                orderflow_cfg=ORDERFLOW_CFG,
                allowed_external_symbols=allowed,
            )
            rep = eng.startup_check()
            if not rep.ok:
                logging.error("[%s] STARTUP CHECK FAILED: %s", sym, rep.errors)
                return 2
            for w in rep.warnings:
                logging.warning("[%s] %s", sym, w)
            sleeves.append((sym, eng))

        for sym, eng in sleeves:
            eng.prepare()

        logging.warning(
            "LIVE MODE ACTIVE: symbols=%s interval=%s wallet=%.2f sleeve_cap=%.2f risk=%.1f%% max_lev=%.0fx",
            SYMBOLS, INTERVAL, wallet, limits.max_capital, RISK_PER_TRADE * 100.0, MAX_LEVERAGE,
        )

        last_sync = time.monotonic()
        while True:
            if time.monotonic() - last_sync > 3600.0:
                try:
                    ex.sync_time()
                    last_sync = time.monotonic()
                except ExchangeError as exc:
                    logging.warning("periodic sync_time failed: %s", exc)
            try:
                wallet = _wallet_usdt(ex.account())
                if wallet > 0:
                    new_lim = _sleeve_limits(wallet)
                    for _, eng in sleeves:
                        eng.limits = new_lim
            except ExchangeError as exc:
                logging.warning("wallet refresh failed (keeping prior limits): %s", exc)

            for sym, eng in sleeves:
                try:
                    st = eng.step()
                    logging.info("cycle %s %s", sym, json.dumps(st, default=str))
                except Exception as exc:
                    logging.exception("cycle %s failed: %s", sym, exc)
            time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except BaseException:
        traceback.print_exc()
        log_fh.flush()
        raise
