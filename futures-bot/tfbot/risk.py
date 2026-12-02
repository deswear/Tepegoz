"""Position sizing, exchange filter rounding and daily-loss accounting.

Sizing (identical in backtest / paper / testnet / live):
  equity_for_risk = min(allocated_capital, available_equity)
  risk_budget     = equity_for_risk * risk_per_trade
  cost_per_unit   = price * cost_rate * 2              (entry + exit fee/spread/slippage)
  qty_risk        = risk_budget / (stop_distance + cost_per_unit)
  qty_cap         = min(max_position_notional, equity_for_risk * max_leverage) / price
  qty             = floor_to_step(min(qty_risk, qty_cap))
  Skip the trade if qty < minQty or qty * price < minNotional
  (rounding *up* to the exchange minimum would exceed the risk limit).
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from decimal import Decimal, ROUND_DOWN, ROUND_HALF_UP
from typing import Optional


@dataclass(frozen=True)
class SymbolFilters:
    tick_size: float
    step_size: float
    min_qty: float
    max_qty: float
    min_notional: float
    market_step_size: float = 0.0
    market_min_qty: float = 0.0
    market_max_qty: float = 0.0

    @classmethod
    def from_exchange_info(cls, sym: dict) -> "SymbolFilters":
        f = {x["filterType"]: x for x in sym["filters"]}
        lot, price = f["LOT_SIZE"], f["PRICE_FILTER"]
        mkt = f.get("MARKET_LOT_SIZE", lot)
        notional = f.get("MIN_NOTIONAL", {}).get("notional", "0")
        return cls(float(price["tickSize"]), float(lot["stepSize"]), float(lot["minQty"]),
                   float(lot["maxQty"]), float(notional), float(mkt["stepSize"]),
                   float(mkt["minQty"]), float(mkt["maxQty"]))


def floor_step(x: float, step: float) -> float:
    if step <= 0:
        return x
    q = (Decimal(repr(x)) / Decimal(repr(step))).to_integral_value(rounding=ROUND_DOWN)
    return float(q * Decimal(repr(step)))


def round_tick(x: float, tick: float) -> float:
    q = (Decimal(repr(x)) / Decimal(repr(tick))).to_integral_value(rounding=ROUND_HALF_UP)
    return float(q * Decimal(repr(tick)))


def fmt(x: float, step: float) -> str:
    """Decimal string with the step's precision (no scientific notation)."""
    d = Decimal(repr(step)).normalize()
    places = max(0, -d.as_tuple().exponent)
    return f"{x:.{places}f}"


@dataclass(frozen=True)
class RiskLimits:
    max_capital: float           # USDT allocated to the bot
    risk_per_trade: float        # fraction, e.g. 0.005 = 0.5 %
    max_position_notional: float # USDT
    max_leverage: float
    daily_max_loss: float        # USDT, positive number

    def validate(self) -> list[str]:
        errs = []
        for name in ("max_capital", "risk_per_trade", "max_position_notional", "max_leverage", "daily_max_loss"):
            v = getattr(self, name)
            if v is None or not math.isfinite(v) or v <= 0:
                errs.append(f"{name} must be a positive number")
        if self.risk_per_trade and self.risk_per_trade > 0.05:
            errs.append("risk_per_trade > 5 % is refused")
        if self.max_leverage and self.max_leverage > 20:
            errs.append("max_leverage > 20 is refused")
        return errs


@dataclass(frozen=True)
class SizeDecision:
    qty: float
    ok: bool
    reason: str
    risk_budget: float = 0.0
    est_risk: float = 0.0
    notional: float = 0.0


def size_position(price: float, stop_distance: float, available_equity: float,
                  limits: RiskLimits, filters: SymbolFilters, cost_rate: float,
                  step: Optional[float] = None) -> SizeDecision:
    if price <= 0 or stop_distance <= 0:
        return SizeDecision(0.0, False, "invalid price or stop distance")
    equity = min(limits.max_capital, available_equity)
    if equity <= 0:
        return SizeDecision(0.0, False, "no equity available")
    budget = equity * limits.risk_per_trade
    per_unit_risk = stop_distance + price * cost_rate * 2
    qty_risk = budget / per_unit_risk
    cap_notional = min(limits.max_position_notional, equity * limits.max_leverage)
    qty_cap = cap_notional / price
    qty = floor_step(min(qty_risk, qty_cap, filters.max_qty), step or filters.step_size)
    est_risk = qty * per_unit_risk
    notional = qty * price
    if qty <= 0 or qty < filters.min_qty:
        return SizeDecision(0.0, False, f"qty {qty} below minQty {filters.min_qty}; risk limit would be exceeded", budget)
    if notional < filters.min_notional:
        return SizeDecision(0.0, False, f"notional {notional:.2f} below exchange minimum {filters.min_notional}; "
                                         f"risk limit would be exceeded", budget)
    if est_risk > budget * (1 + 1e-9):
        return SizeDecision(0.0, False, "rounded size exceeds risk budget", budget)
    capped = " (capped by notional/leverage)" if qty_cap < qty_risk else ""
    return SizeDecision(qty, True, f"risk {est_risk:.2f} <= budget {budget:.2f}{capped}", budget, est_risk, notional)


def daily_pnl(income_rows: list[dict], unrealized_now: float, unrealized_day_start: float) -> float:
    """Realized PnL + commission + funding (income rows since UTC midnight) + change in unrealized PnL."""
    kinds = {"REALIZED_PNL", "COMMISSION", "FUNDING_FEE", "SPECIAL_FUNDING_FEE"}
    s = sum(float(r["income"]) for r in income_rows if r.get("incomeType") in kinds)
    return s + unrealized_now - unrealized_day_start
