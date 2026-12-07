"""Settings from environment variables (optionally loaded from a local .env file).

Risk limits have NO defaults: the user must set them. Keys are read only from the
environment and are never logged or written to state files.
"""
from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Optional

from .exchange import LIVE_URL, TESTNET_URL
from .risk import RiskLimits
from .vault import unseal_secret

MODES = ("backtest", "paper", "testnet", "live")


def load_dotenv(path: str = ".env") -> None:
    """Tiny .env loader; real environment variables take precedence."""
    if not os.path.exists(path):
        return
    vals = {}
    with open(path, encoding="utf-8-sig") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k, v = k.strip(), v.strip().strip('"').strip("'")
            if k:
                vals[k] = unseal_secret(v)  # decrypt dpapi: secrets strictly in memory
    for k, v in vals.items():
        if k not in os.environ:
            os.environ[k] = v


def _f(name: str) -> Optional[float]:
    v = os.environ.get(name, "").strip()
    if not v:
        return None
    try:
        return float(v)
    except ValueError:
        return float("nan")


def _b(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on")


@dataclass
class Settings:
    mode: str = "paper"
    symbol: str = "BTCUSDT"
    interval: str = "1h"
    live_trading_enabled: bool = False
    limits: Optional[RiskLimits] = None
    limit_errors: tuple = ()
    base_url: str = ""
    api_key: str = ""
    api_secret: str = ""
    state_dir: str = "state"
    artifacts_dir: str = "artifacts"
    poll_seconds: float = 15.0
    max_entry_slippage: float = 0.001
    max_signal_delay_ms: int = 5 * 60 * 1000
    down_alert_after: int = 3
    paper_balance: float = 10_000.0

    def __repr__(self):
        return f"Settings(mode={self.mode}, symbol={self.symbol}, interval={self.interval}, key_set={bool(self.api_key)})"


def from_env(mode: Optional[str] = None) -> Settings:
    mode = (mode or os.environ.get("TFB_MODE") or "paper").strip().lower()
    if mode not in MODES:
        raise SystemExit(f"unknown mode {mode!r}; choose one of {MODES}")
    s = Settings(mode=mode)
    s.symbol = os.environ.get("TFB_SYMBOL", "BTCUSDT").strip().upper()
    s.interval = os.environ.get("TFB_INTERVAL", "1h").strip()
    s.live_trading_enabled = _b("LIVE_TRADING_ENABLED")
    s.state_dir = os.environ.get("TFB_STATE_DIR", "state")
    s.artifacts_dir = os.environ.get("TFB_ARTIFACTS_DIR", "artifacts")
    s.poll_seconds = _f("TFB_POLL_SECONDS") or 15.0
    s.max_entry_slippage = (_f("TFB_MAX_ENTRY_SLIPPAGE_PCT") or 0.1) / 100
    s.paper_balance = _f("TFB_PAPER_BALANCE_USDT") or 10_000.0
    pct = _f("MAX_RISK_PER_TRADE_PCT")
    lim = RiskLimits(
        max_capital=_f("MAX_CAPITAL_USDT"),
        risk_per_trade=None if pct is None else pct / 100,
        max_position_notional=_f("MAX_POSITION_NOTIONAL_USDT"),
        max_leverage=_f("MAX_LEVERAGE"),
        daily_max_loss=_f("DAILY_MAX_LOSS_USDT"),
    )
    s.limit_errors = tuple(lim.validate())
    s.limits = None if s.limit_errors else lim
    if mode == "live":
        s.base_url = LIVE_URL
        s.api_key = os.environ.get("BINANCE_LIVE_API_KEY", "")
        s.api_secret = os.environ.get("BINANCE_LIVE_API_SECRET", "")
    elif mode == "testnet":
        s.base_url = os.environ.get("TFB_TESTNET_URL", TESTNET_URL)
        s.api_key = os.environ.get("BINANCE_TESTNET_API_KEY", "")
        s.api_secret = os.environ.get("BINANCE_TESTNET_API_SECRET", "")
    else:
        s.base_url = os.environ.get("TFB_MARKET_DATA_URL", LIVE_URL)
    return s
