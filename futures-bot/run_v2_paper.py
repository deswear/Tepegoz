import os
import sys
import time
import traceback
from pathlib import Path

BASE = Path(__file__).resolve().parent
os.chdir(BASE)
sys.path.insert(0, str(BASE / ".venv" / "Lib" / "site-packages"))
sys.path.insert(0, str(BASE))

state_dir = BASE / "state"
state_dir.mkdir(exist_ok=True)
from tfbot.hardening import open_bounded_console_log, verify_startup_integrity
log_fh = open_bounded_console_log(str(state_dir / "tfbot_paper_console.log"))
if sys.stdout is None:
    sys.stdout = log_fh
if sys.stderr is None:
    sys.stderr = log_fh

print(f"[launcher] starting pid={os.getpid()} ts={time.strftime('%Y-%m-%d %H:%M:%S')}", flush=True)
verify_startup_integrity(str(BASE), strict=False)

os.environ.update({
    "TFB_STRATEGY": "v2",
    "LIVE_TRADING_ENABLED": "false",
    "TFB_PAPER_BALANCE_USDT": "10000",
    "MAX_CAPITAL_USDT": "10000",
    "MAX_RISK_PER_TRADE_PCT": "1",
    "MAX_POSITION_NOTIONAL_USDT": "30000",
    "MAX_LEVERAGE": "3",
    "DAILY_MAX_LOSS_USDT": "500",
})

from tfbot.cli import main

if __name__ == "__main__":
    try:
        raise SystemExit(main(["run", "--mode", "paper"]))
    except BaseException:
        traceback.print_exc()
        log_fh.flush()
        raise
