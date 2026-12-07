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
log_fh = open_bounded_console_log(str(state_dir / "spot_live_console.log"))
if sys.stdout is None:
    sys.stdout = log_fh
if sys.stderr is None:
    sys.stderr = log_fh

print(f"[launcher] starting pid={os.getpid()} ts={time.strftime('%Y-%m-%d %H:%M:%S')}", flush=True)
verify_startup_integrity(str(BASE), strict=True)

from tfbot.cli import main

if __name__ == "__main__":
    try:
        raise SystemExit(main(["spot", "--mode", "live"]))
    except BaseException:
        traceback.print_exc()
        log_fh.flush()
        raise
