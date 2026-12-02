"""Event-driven bar backtest using the same strategy and sizing as live trading.

Execution model (fixed in advance):
  * Signals are computed at the close of bar t; orders fill at the OPEN of bar t+1.
  * Every fill pays cost_rate = taker_fee + half_spread + slippage, applied to price
    (buy fills higher, sell fills lower) -- fee is charged on notional separately.
  * Protective stop is checked intrabar from the entry bar onward. If the bar opens
    beyond the stop (gap) the fill is the open, otherwise the stop price; both then pay
    spread + slippage.
  * Optional take-profit: if stop and target are both inside the same bar, the STOP
    is assumed to fill first (conservative).
  * Funding: every funding timestamp ts with entry_time <= ts <= exit_time is charged
    (pnl -= side * qty * price * rate) at the bar open nearest ts.
  * A position still open at the end of the window is closed at the last close (with costs).
"""
from __future__ import annotations

import bisect
from dataclasses import dataclass, field, asdict
from typing import Optional

from .data import Bar
from .risk import RiskLimits, SymbolFilters, size_position
from .strategy import DonchianStrategy, StrategyParams


@dataclass(frozen=True)
class CostModel:
    taker_fee: float = 0.0005     # 0.05 % per side (Binance VIP0 USDⓈ-M taker; verify with commissionRate)
    half_spread: float = 0.00005  # 0.5 bp
    slippage: float = 0.0002      # 2 bp per fill
    funding: bool = True

    def scaled(self, m: float) -> "CostModel":
        return CostModel(self.taker_fee * m, self.half_spread * m, self.slippage * m, self.funding)

    @property
    def price_impact(self) -> float:
        return self.half_spread + self.slippage

    @property
    def total_rate(self) -> float:
        return self.taker_fee + self.half_spread + self.slippage


@dataclass
class Trade:
    side: int
    entry_time: int
    entry_price: float
    qty: float
    stop: float
    exit_time: int = 0
    exit_price: float = 0.0
    exit_reason: str = ""
    fees: float = 0.0
    funding: float = 0.0
    gross: float = 0.0
    net: float = 0.0
    risk: float = 0.0

    @property
    def r_multiple(self) -> float:
        return self.net / self.risk if self.risk else 0.0


@dataclass
class Result:
    trades: list[Trade]
    equity_curve: list[tuple[int, float]]
    start_equity: float
    skipped: list[tuple[int, str]] = field(default_factory=list)

    def metrics(self) -> dict:
        return compute_metrics(self.trades, self.equity_curve, self.start_equity, len(self.skipped))


def compute_metrics(trades, curve, start_equity, skipped=0) -> dict:
    nets = [t.net for t in trades]
    gp = sum(x for x in nets if x > 0)
    gl = -sum(x for x in nets if x < 0)
    end = curve[-1][1] if curve else start_equity
    peak, mdd = start_equity, 0.0
    for _, e in curve:
        peak = max(peak, e)
        mdd = max(mdd, (peak - e) / peak if peak > 0 else 0)
    n = len(trades)
    return {
        "trades": n,
        "net_pnl": round(end - start_equity, 2),
        "net_return_pct": round((end / start_equity - 1) * 100, 2),
        "expectancy_per_trade": round(sum(nets) / n, 2) if n else 0.0,
        "expectancy_r": round(sum(t.r_multiple for t in trades) / n, 3) if n else 0.0,
        "profit_factor": round(gp / gl, 3) if gl > 0 else (float("inf") if gp > 0 else 0.0),
        "win_rate_pct": round(100 * sum(1 for x in nets if x > 0) / n, 1) if n else 0.0,
        "max_drawdown_pct": round(mdd * 100, 2),
        "fees_paid": round(sum(t.fees for t in trades), 2),
        "funding_paid": round(sum(t.funding for t in trades), 2),
        "skipped_signals": skipped,
    }


def run_backtest(bars: list[Bar], funding: list[tuple[int, float]], params: StrategyParams,
                 costs: CostModel, limits: RiskLimits, filters: SymbolFilters,
                 start_time: int, end_time: int, start_equity: float,
                 take_profit_r: Optional[float] = None, strategy=None) -> Result:
    """Trade only bars with start_time <= open_time < end_time; earlier bars are warm-up."""
    strat = strategy or DonchianStrategy(params)
    H = [b.high for b in bars]
    L = [b.low for b in bars]
    C = [b.close for b in bars]
    atr = strat.precompute(H, L, C)
    f_times = [t for t, _ in funding]

    equity = start_equity
    pos: Optional[Trade] = None
    pending: Optional[tuple] = None  # ("ENTER", side, stop_dist, qty, risk) or ("EXIT",)
    trades: list[Trade] = []
    skipped: list[tuple[int, str]] = []
    curve: list[tuple[int, float]] = []
    target = None

    def close(tr: Trade, t: int, raw_price: float, reason: str):
        nonlocal equity, pos
        px = raw_price * (1 - tr.side * costs.price_impact)
        fee = px * tr.qty * costs.taker_fee
        if costs.funding:
            i0 = bisect.bisect_left(f_times, tr.entry_time)
            i1 = bisect.bisect_right(f_times, t)
            fund = 0.0
            for ft, rate in funding[i0:i1]:
                j = min(max(bisect.bisect_right(open_times, ft) - 1, 0), len(bars) - 1)
                fund += tr.side * tr.qty * bars[j].open * rate
            tr.funding = fund
        tr.exit_time, tr.exit_price, tr.exit_reason = t, px, reason
        tr.fees += fee
        tr.gross = tr.side * (px - tr.entry_price) * tr.qty
        tr.net = tr.gross - tr.fees - tr.funding
        equity += tr.net
        trades.append(tr)
        pos = None

    open_times = [b.open_time for b in bars]
    first = bisect.bisect_left(open_times, start_time)
    last = bisect.bisect_left(open_times, end_time) - 1
    for i in range(first, last + 1):
        b = bars[i]
        # 1) execute pending order at this bar's open
        if pending is not None:
            if pending[0] == "EXIT" and pos is not None:
                close(pos, b.open_time, b.open, "signal exit")
            elif pending[0] == "ENTER" and pos is None:
                _, side, dist, qty, risk = pending
                px = b.open * (1 + side * costs.price_impact)
                pos = Trade(side, b.open_time, px, qty, px - side * dist, risk=risk)
                pos.fees = px * qty * costs.taker_fee
                target = px + side * take_profit_r * dist if take_profit_r else None
            pending = None
        # 2) intrabar stop / target
        if pos is not None:
            s = pos.side
            stop_hit = (b.low <= pos.stop) if s > 0 else (b.high >= pos.stop)
            tgt_hit = target is not None and ((b.high >= target) if s > 0 else (b.low <= target))
            if stop_hit:  # stop wins when both are touched (conservative)
                gap = (b.open <= pos.stop) if s > 0 else (b.open >= pos.stop)
                close(pos, b.open_time, b.open if gap else pos.stop, "stop")
            elif tgt_hit:
                close(pos, b.open_time, target, "target")
        # 3) mark-to-market
        unreal = pos.side * (b.close - pos.entry_price) * pos.qty - pos.fees if pos else 0.0
        curve.append((b.close_time, equity + unreal))
        # 4) decide at close
        if i == last:
            break
        side_now = pos.side if pos else 0
        sig = strat.decide(H, L, C, i, side_now, atr[i])
        if sig.action == "EXIT":
            pending = ("EXIT",)
        elif sig.action == "ENTER":
            d = size_position(b.close, sig.stop_distance, equity, limits, filters, costs.total_rate)
            if d.ok:
                pending = ("ENTER", sig.side, sig.stop_distance, d.qty, d.est_risk)
            else:
                skipped.append((b.close_time, d.reason))
    if pos is not None:
        lb = bars[last]
        close(pos, lb.close_time, lb.close, "end of window")
        curve[-1] = (lb.close_time, equity)
    return Result(trades, curve, start_equity, skipped)


def buy_and_hold(bars: list[Bar], funding, costs: CostModel, start_time: int, end_time: int,
                 start_equity: float) -> dict:
    """Reference: 1x long perpetual held over the whole window (with fees, spread, slippage, funding)."""
    sel = [b for b in bars if start_time <= b.open_time < end_time]
    if not sel:
        return {}
    entry = sel[0].open * (1 + costs.price_impact)
    qty = start_equity / entry
    fees = entry * qty * costs.taker_fee
    fund = 0.0
    if costs.funding:
        idx = {b.open_time: b.open for b in sel}
        for ft, rate in funding:
            if sel[0].open_time <= ft <= sel[-1].close_time:
                p = idx.get(ft - ft % 3600000, sel[0].open)
                fund += qty * p * rate
    curve, peak, mdd = [], start_equity, 0.0
    for b in sel:
        e = start_equity + (b.close - entry) * qty - fees
        peak = max(peak, e)
        mdd = max(mdd, (peak - e) / peak)
    exitp = sel[-1].close * (1 - costs.price_impact)
    fees += exitp * qty * costs.taker_fee
    net = (exitp - entry) * qty - fees - fund
    return {"net_pnl": round(net, 2), "net_return_pct": round(net / start_equity * 100, 2),
            "max_drawdown_pct": round(mdd * 100, 2), "funding_paid": round(fund, 2)}


def trades_to_dicts(trades: list[Trade]) -> list[dict]:
    return [asdict(t) | {"r_multiple": round(t.r_multiple, 3)} for t in trades]
