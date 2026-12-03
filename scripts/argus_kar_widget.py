#!/usr/bin/env python3
"""TEPEGÖZ Kâr — Always-on-top floating desktop P&L widget for Tepegöz Trader / Jarvis Asistan.

Zero external dependencies (Python 3 stdlib only: tkinter, urllib, json).
Polls http://127.0.0.1:<ARGUS_PORT>/api/trader/widget and renders live equity,
peak/drawdown, daily realized/open PnL, trade counts, and open positions.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from typing import Any

DPAPI_PREFIX = "dpapi:v1:"
DEFAULT_PORT = int(os.getenv("ARGUS_PORT", "4545") or "4545")
DEFAULT_URL = os.getenv("ARGUS_WIDGET_URL", f"http://127.0.0.1:{DEFAULT_PORT}/api/trader/widget")
DEFAULT_POLL_MS = 5000

COLORS = {
    "bg": "#0f141b",
    "bar": "#0c1117",
    "border": "#223041",
    "ink": "#eef4fb",
    "muted": "#8b9bb0",
    "green": "#38d989",
    "red": "#ff6b6b",
    "amber": "#f5b942",
}


def unseal_dpapi_token(value: str) -> str:
    """Unseal a Windows DPAPI dpapi:v1:... token if running on Windows."""
    raw = str(value or "").strip()
    if not raw.startswith(DPAPI_PREFIX):
        return raw
    if sys.platform != "win32":
        return ""
    payload = raw[len(DPAPI_PREFIX):].strip()
    if not payload:
        return ""
    script = (
        "$ErrorActionPreference='Stop';"
        "Add-Type -AssemblyName System.Security;"
        "$raw=[Convert]::FromBase64String($env:ARGUS_DPAPI_B64);"
        "$out=[System.Security.Cryptography.ProtectedData]::Unprotect("
        "$raw,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);"
        "[Console]::Out.Write([Convert]::ToBase64String($out))"
    )
    encoded = base64.b64encode(script.encode("utf-16le")).decode("ascii")
    env = dict(os.environ)
    env["ARGUS_DPAPI_B64"] = payload
    try:
        out = subprocess.check_output(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
            env=env,
            timeout=5,
            text=True,
        ).strip()
        return base64.b64decode(out).decode("utf-8") if out else ""
    except Exception:
        return ""


def validate_widget_url(url: str) -> str:
    """Ensure the widget only polls a valid HTTP(S) endpoint without embedded credentials."""
    parsed = urllib.parse.urlsplit(str(url or "").strip())
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("Widget URL must be http:// or https:// with a valid host")
    if parsed.username or parsed.password:
        raise ValueError("Embedded credentials in widget URL are not allowed")
    return urllib.parse.urlunsplit(parsed)


def format_signed_money(amount: float, symbol: str = "$", digits: int = 2) -> str:
    val = float(amount or 0.0)
    sign = "+" if val > 0 else "-" if val < 0 else ""
    return f"{sign}{symbol}{abs(val):.{digits}f}"


def format_signed_pct(pct: float) -> str:
    val = float(pct or 0.0)
    sign = "+" if val > 0 else "-" if val < 0 else ""
    return f"{sign}{abs(val):.2f}%"


def compute_drawdown_pct(equity: float, peak_equity: float) -> float:
    peak = float(peak_equity or 0.0)
    eq = float(equity or 0.0)
    if peak <= 0 or eq >= peak:
        return 0.0
    return round(((peak - eq) / peak) * 100.0, 2)


def format_position_row(pos: dict[str, Any], currency_symbol: str = "$") -> dict[str, str]:
    symbol = str(pos.get("symbol") or "").upper()[:12]
    badge = str(pos.get("badge") or "").strip()
    if not badge:
        side = str(pos.get("side") or "LONG").upper()
        letter = "S" if side in ("SHORT", "SELL", "S") else "L"
        lev = int(pos.get("leverage") or 1)
        badge = f"{letter}{lev}x" if lev > 1 else letter
    pnl_usd = float(pos.get("pnlUsd", pos.get("pnl_usd", 0.0)) or 0.0)
    pnl_pct = float(pos.get("pnlPct", pos.get("pnl_pct", 0.0)) or 0.0)
    return {
        "symbol": symbol,
        "badge": badge,
        "pnl_text": format_signed_money(pnl_usd, currency_symbol, 2),
        "pct_text": format_signed_pct(pnl_pct),
        "tone": "green" if pnl_usd > 0 else "red" if pnl_usd < 0 else "muted",
    }


def format_widget_view(payload: dict[str, Any]) -> dict[str, Any]:
    """Normalize raw /api/trader/widget JSON into display-ready lines matching TEPEGÖZ Kâr."""
    sym = str(payload.get("currencySymbol") or "$")
    equity = float(payload.get("equity") or 0.0)
    peak = max(float(payload.get("peakEquity") or equity), equity)
    dd = payload.get("drawdownPct")
    drawdown_pct = float(dd) if dd is not None else compute_drawdown_pct(equity, peak)
    realized = float(payload.get("realizedPnl") or 0.0)
    unrealized = float(payload.get("unrealizedPnl") or 0.0)
    today = payload.get("todayPnl")
    today_pnl = float(today) if today is not None else round(realized + unrealized, 3)
    closed_count = int(payload.get("closedCount") or 0)
    winning_count = int(payload.get("winningCount") or 0)
    raw_positions = payload.get("positions") if isinstance(payload.get("positions"), list) else []
    rows = [format_position_row(p, sym) for p in raw_positions[:8] if isinstance(p, dict)]

    now_clock = datetime.now().strftime("%H:%M:%S")
    data_time = str(payload.get("dataTime") or now_clock)
    refreshed_at = str(payload.get("refreshedAt") or now_clock)
    price_source = str(payload.get("priceSource") or "canlı fiyat")

    raw_vault = payload.get("profitVault")
    vault_dict = raw_vault if isinstance(raw_vault, dict) else {}
    raw_locked = None
    for key in ("lockedProfitUsd", "vaultBalance", "lockedProfitTry"):
        if vault_dict.get(key) is not None and vault_dict.get(key) != "":
            raw_locked = vault_dict.get(key)
            break
    try:
        locked_profit = max(0.0, float(raw_locked or 0.0))
    except (TypeError, ValueError):
        locked_profit = 0.0
    raw_sweeps = vault_dict.get("sweepCount")
    if raw_sweeps is None or raw_sweeps == "":
        raw_sweeps = vault_dict.get("totalRealizedCount")
    try:
        sweep_count = max(0, int(float(raw_sweeps or 0)))
    except (TypeError, ValueError):
        sweep_count = 0
    if locked_profit > 0:
        sweep_suffix = f" • {sweep_count} kilit" if sweep_count > 0 else ""
        vault_line = f"Kilitli Kâr: {format_signed_money(locked_profit, sym, 2)}{sweep_suffix}"
    else:
        vault_line = ""

    try:
        risk_halt_until = max(0, int(float(payload.get("riskHaltUntil") or 0)))
    except (TypeError, ValueError):
        risk_halt_until = 0
    if payload.get("riskHaltActive") is not None:
        risk_halt_active = bool(payload.get("riskHaltActive"))
    else:
        risk_halt_active = risk_halt_until > int(datetime.now().timestamp() * 1000)
    risk_badge = "RİSK KİLİDİ AKTİF" if risk_halt_active else ""

    return {
        "title": str(payload.get("title") or "TEPEGÖZ Kâr"),
        "equity_line": f"Kasa {sym}{equity:.2f}",
        "peak_line": f"Zirve {sym}{peak:.2f} • Düşüş %{drawdown_pct:.2f}",
        "today_line": f"Bugün: {format_signed_money(today_pnl, sym, 3)}",
        "today_tone": "green" if today_pnl > 0 else "red" if today_pnl < 0 else "muted",
        "breakdown_line": (
            f"Gerçekleşen {format_signed_money(realized, sym, 3)} • "
            f"Açık {format_signed_money(unrealized, sym, 3)}"
        ),
        "counts_line": f"Kapanan {closed_count} • kazanan {winning_count}",
        "vault_locked": round(locked_profit, 2),
        "vault_sweep_count": sweep_count,
        "vault_line": vault_line,
        "risk_halt_active": risk_halt_active,
        "risk_halt_until": risk_halt_until,
        "risk_badge": risk_badge,
        "rows": rows,
        "footer_line": f"Veri {data_time} • yenileme {refreshed_at} • {price_source}",
    }


def fetch_widget_payload(url: str, token: str = "", timeout: float = 3.0) -> dict[str, Any]:
    clean_url = validate_widget_url(url)
    headers = {"Accept": "application/json", "Cache-Control": "no-cache"}
    clean_token = unseal_dpapi_token(token)
    if clean_token:
        headers["X-Argus-Token"] = clean_token
    req = urllib.request.Request(clean_url, headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read(256 * 1024).decode("utf-8")
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("Invalid widget JSON payload")
    return data


def build_demo_payload() -> dict[str, Any]:
    clock = datetime.now().strftime("%H:%M:%S")
    return {
        "ok": True,
        "title": "TEPEGÖZ Kâr",
        "currencySymbol": "$",
        "equity": 103.99,
        "peakEquity": 105.55,
        "drawdownPct": 1.48,
        "todayPnl": 0.288,
        "realizedPnl": -0.193,
        "unrealizedPnl": 0.480,
        "closedCount": 5,
        "winningCount": 0,
        "profitVault": {
            "lockedProfitUsd": 0.0,
            "vaultBalance": 0.0,
            "sweepCount": 0,
        },
        "riskHaltActive": False,
        "riskHaltUntil": 0,
        "positions": [
            {"symbol": "SUIUSDT", "side": "SHORT", "leverage": 2, "badge": "S2x", "pnlUsd": -0.19, "pnlPct": -0.72},
            {"symbol": "ETHUSDT", "side": "LONG", "leverage": 1, "badge": "L", "pnlUsd": -0.12, "pnlPct": -2.28},
            {"symbol": "BTCUSDT", "side": "SHORT", "leverage": 8, "badge": "S8x", "pnlUsd": 0.79, "pnlPct": 2.11},
        ],
        "dataTime": clock,
        "refreshedAt": clock,
        "priceSource": "örnek önizleme",
    }


def run_gui(url: str, token: str, poll_ms: int, demo: bool = False) -> None:
    import tkinter as tk

    root = tk.Tk()
    root.title("TEPEGÖZ Kâr")
    root.overrideredirect(True)
    root.attributes("-topmost", True)
    try:
        root.attributes("-alpha", 0.96)
    except tk.TclError:
        pass
    root.configure(bg=COLORS["border"])

    width = 316
    screen_w = root.winfo_screenwidth()
    root.geometry(f"{width}x248+{max(12, screen_w - width - 18)}+24")

    drag_state = {"x": 0, "y": 0}
    compact_state = {"collapsed": False, "has_risk": False, "has_vault": False}

    def sync_height() -> None:
        if compact_state["collapsed"]:
            extra = 22 if compact_state["has_risk"] else 0
            root.geometry(f"{width}x{90 + extra}")
        else:
            extra = (22 if compact_state["has_risk"] else 0) + (18 if compact_state["has_vault"] else 0)
            root.geometry(f"{width}x{248 + extra}")

    outer = tk.Frame(root, bg=COLORS["bg"], padx=0, pady=0)
    outer.pack(fill="both", expand=True, padx=1, pady=1)

    bar = tk.Frame(outer, bg=COLORS["bar"], padx=10, pady=6)
    bar.pack(fill="x")

    def on_drag_start(event: Any) -> None:
        drag_state["x"] = event.x
        drag_state["y"] = event.y

    def on_drag_move(event: Any) -> None:
        nx = root.winfo_x() + (event.x - drag_state["x"])
        ny = root.winfo_y() + (event.y - drag_state["y"])
        root.geometry(f"+{nx}+{ny}")

    dot_lbl = tk.Label(bar, text="●", fg=COLORS["green"], bg=COLORS["bar"], font=("Segoe UI", 9))
    dot_lbl.pack(side="left", padx=(0, 6))
    title_lbl = tk.Label(bar, text="TEPEGÖZ Kâr", fg=COLORS["ink"], bg=COLORS["bar"], font=("Segoe UI", 9, "bold"))
    title_lbl.pack(side="left")

    close_btn = tk.Label(bar, text="×", fg=COLORS["muted"], bg=COLORS["bar"], font=("Segoe UI", 11), cursor="hand2")
    close_btn.pack(side="right", padx=(8, 0))
    close_btn.bind("<Button-1>", lambda _e: root.destroy())

    body = tk.Frame(outer, bg=COLORS["bg"], padx=12, pady=8)
    body.pack(fill="both", expand=True)

    equity_lbl = tk.Label(body, text="Kasa --", fg=COLORS["ink"], bg=COLORS["bg"], font=("Segoe UI", 17, "bold"), anchor="w")
    equity_lbl.pack(fill="x")

    peak_lbl = tk.Label(body, text="Zirve -- • Düşüş %0.00", fg=COLORS["muted"], bg=COLORS["bg"], font=("Segoe UI", 9), anchor="w")
    peak_lbl.pack(fill="x", pady=(1, 6))

    risk_badge_lbl = tk.Label(
        body,
        text="RİSK KİLİDİ AKTİF",
        fg=COLORS["amber"],
        bg="#2b171b",
        font=("Segoe UI", 8, "bold"),
        padx=6,
        pady=2,
        anchor="w",
    )

    details = tk.Frame(body, bg=COLORS["bg"])
    details.pack(fill="both", expand=True)

    today_lbl = tk.Label(details, text="Bugün: $0.000", fg=COLORS["green"], bg=COLORS["bg"], font=("Segoe UI", 10, "bold"), anchor="w")
    today_lbl.pack(fill="x")

    breakdown_lbl = tk.Label(details, text="Gerçekleşen $0.000 • Açık $0.000", fg=COLORS["muted"], bg=COLORS["bg"], font=("Segoe UI", 9), anchor="w")
    breakdown_lbl.pack(fill="x", pady=(1, 0))

    counts_lbl = tk.Label(details, text="Kapanan 0 • kazanan 0", fg=COLORS["amber"], bg=COLORS["bg"], font=("Segoe UI", 9), anchor="w")
    counts_lbl.pack(fill="x", pady=(1, 6))

    vault_lbl = tk.Label(details, text="", fg=COLORS["green"], bg=COLORS["bg"], font=("Segoe UI", 8, "bold"), anchor="w")

    pos_frame = tk.Frame(details, bg=COLORS["bg"])
    pos_frame.pack(fill="x")

    foot_lbl = tk.Label(details, text="Bağlanıyor...", fg=COLORS["muted"], bg=COLORS["bg"], font=("Segoe UI", 8), anchor="w")
    foot_lbl.pack(fill="x", pady=(8, 0))

    def toggle_compact(_event: Any = None) -> None:
        compact_state["collapsed"] = not compact_state["collapsed"]
        if compact_state["collapsed"]:
            details.pack_forget()
        else:
            details.pack(fill="both", expand=True)
        sync_height()

    min_btn = tk.Label(bar, text="—", fg=COLORS["muted"], bg=COLORS["bar"], font=("Segoe UI", 10), cursor="hand2")
    min_btn.pack(side="right", padx=(6, 4))
    min_btn.bind("<Button-1>", toggle_compact)

    for w in (bar, title_lbl, dot_lbl):
        w.bind("<Button-1>", on_drag_start)
        w.bind("<B1-Motion>", on_drag_move)

    def render_view(view: dict[str, Any], online: bool = True) -> None:
        risk_active = bool(view.get("risk_halt_active"))
        if not online:
            dot_lbl.configure(fg=COLORS["red"])
        elif risk_active:
            dot_lbl.configure(fg=COLORS["amber"])
        else:
            dot_lbl.configure(fg=COLORS["green"])
        equity_lbl.configure(text=view["equity_line"])
        peak_lbl.configure(text=view["peak_line"])

        if risk_active:
            risk_badge_lbl.configure(text=view.get("risk_badge") or "RİSK KİLİDİ AKTİF")
            if not risk_badge_lbl.winfo_manager():
                if details.winfo_manager():
                    risk_badge_lbl.pack(before=details, anchor="w", pady=(0, 4))
                else:
                    risk_badge_lbl.pack(anchor="w", pady=(0, 4))
        elif risk_badge_lbl.winfo_manager():
            risk_badge_lbl.pack_forget()

        today_lbl.configure(text=view["today_line"], fg=COLORS[view["today_tone"]])
        breakdown_lbl.configure(text=view["breakdown_line"])
        counts_lbl.configure(text=view["counts_line"])

        vault_line = str(view.get("vault_line") or "")
        if vault_line:
            vault_lbl.configure(text=vault_line)
            if not vault_lbl.winfo_manager():
                vault_lbl.pack(before=pos_frame, fill="x", pady=(0, 4))
        elif vault_lbl.winfo_manager():
            vault_lbl.pack_forget()

        compact_state["has_risk"] = risk_active
        compact_state["has_vault"] = bool(vault_line)
        sync_height()

        for child in pos_frame.winfo_children():
            child.destroy()
        rows = view["rows"]
        if not rows:
            tk.Label(pos_frame, text="Açık pozisyon yok", fg=COLORS["muted"], bg=COLORS["bg"], font=("Consolas", 9), anchor="w").pack(fill="x")
        else:
            for r in rows:
                line = f"{r['symbol']:<10} {r['badge']:<4} {r['pnl_text']:>8} {r['pct_text']:>8}"
                tk.Label(pos_frame, text=line, fg=COLORS[r["tone"]], bg=COLORS["bg"], font=("Consolas", 9), anchor="w").pack(fill="x")
        foot_lbl.configure(text=view["footer_line"])

    def poll() -> None:
        try:
            payload = build_demo_payload() if demo else fetch_widget_payload(url, token=token)
            render_view(format_widget_view(payload), online=True)
        except (urllib.error.URLError, ValueError, OSError) as exc:
            dot_lbl.configure(fg=COLORS["red"])
            foot_lbl.configure(text=f"Sunucu bekleniyor ({type(exc).__name__})")
        root.after(max(1500, poll_ms), poll)

    poll()
    root.mainloop()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="TEPEGÖZ Kâr canlı yüzen masaüstü widget'ı")
    parser.add_argument("--url", default=DEFAULT_URL, help="Tepegöz /api/trader/widget adresi")
    parser.add_argument("--token", default=os.getenv("ARGUS_LAN_TOKEN", ""), help="İsteğe bağlı LAN/DPAPI token")
    parser.add_argument("--poll-ms", type=int, default=DEFAULT_POLL_MS, help="Yenileme aralığı (ms)")
    parser.add_argument("--demo", action="store_true", help="Sunucusuz örnek veri ile göster")
    parser.add_argument("--once", action="store_true", help="GUI açmadan tek seferlik özet yazdır")
    args = parser.parse_args(argv)

    if args.once:
        payload = build_demo_payload() if args.demo else fetch_widget_payload(args.url, token=args.token)
        view = format_widget_view(payload)
        print(view["title"])
        print(view["equity_line"])
        print(view["peak_line"])
        if view.get("risk_badge"):
            print(f"[!] {view['risk_badge']}")
        print(view["today_line"])
        print(view["breakdown_line"])
        print(view["counts_line"])
        if view.get("vault_line"):
            print(view["vault_line"])
        for row in view["rows"]:
            print(f"  {row['symbol']:<10} {row['badge']:<4} {row['pnl_text']:>8} {row['pct_text']:>8}")
        print(view["footer_line"])
        return 0

    run_gui(args.url, args.token, args.poll_ms, demo=args.demo)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
