"use strict";

// Slow 4h trend follower chosen on 2021-01..2024-06 and checked once on unseen 2024-07..2026-10.
// Each coin is long while EMA(fast) > EMA(slow), but only when BTC is above its EMA(regimeDays).
const TREND_CONFIG = Object.freeze({
  coins: ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT", "ADAUSDT", "BNBUSDT", "LTCUSDT"],
  intervalHours: 4,
  fast: 30,
  slow: 150,
  regimeDays: 100,
  costPerSide: 0.0015,
});

function ema(values, period) {
  const k = 2 / (period + 1);
  const out = new Array(values.length);
  let e = values[0];
  for (let i = 0; i < values.length; i++) {
    e = values[i] * k + e * (1 - k);
    out[i] = e;
  }
  return out;
}

// bars: [openTime, open, high, low, close] numbers, oldest first, same timestamps for every coin.
function trendSignals(barsByCoin, cfg = TREND_CONFIG) {
  const btc = barsByCoin[cfg.coins[0]];
  if (!btc || btc.length <= cfg.slow) throw new Error("not enough BTC bars");
  const btcClose = btc.map((b) => Number(b[4]));
  const regime = ema(btcClose, cfg.regimeDays * (24 / cfg.intervalHours));
  const out = {};
  for (const coin of cfg.coins) {
    const bars = barsByCoin[coin];
    if (!bars || bars.length !== btc.length) throw new Error(`bars for ${coin} do not line up with BTC`);
    const close = bars.map((b) => Number(b[4]));
    const fast = ema(close, cfg.fast);
    const slow = ema(close, cfg.slow);
    out[coin] = close.map((_, i) => (i >= cfg.slow && fast[i] > slow[i] && btcClose[i] > regime[i] ? 1 : 0));
  }
  return out;
}

// Signal decided at the close of bar i-1 is filled at the open of bar i; one equal sleeve per coin.
function backtestTrend(barsByCoin, cfg = TREND_CONFIG) {
  const signals = trendSignals(barsByCoin, cfg);
  const n = cfg.coins.length;
  const sleeves = cfg.coins.map(() => ({ equity: 1 / n, held: 0 }));
  const len = barsByCoin[cfg.coins[0]].length;
  let peak = 1;
  let maxDrawdown = 0;
  let trades = 0;
  for (let i = 1; i < len; i++) {
    cfg.coins.forEach((coin, k) => {
      const s = sleeves[k];
      const want = signals[coin][i - 1];
      if (want !== s.held) {
        s.equity *= 1 - cfg.costPerSide;
        s.held = want;
        if (want) trades += 1;
      }
      const bar = barsByCoin[coin][i];
      if (s.held) s.equity *= Number(bar[4]) / Number(bar[1]);
    });
    const total = sleeves.reduce((a, s) => a + s.equity, 0);
    peak = Math.max(peak, total);
    maxDrawdown = Math.max(maxDrawdown, 1 - total / peak);
  }
  const total = sleeves.reduce((a, s) => a + s.equity, 0);
  return { returnPct: round2((total - 1) * 100), maxDrawdownPct: round2(maxDrawdown * 100), trades };
}

// Paper step: marks sleeves to the latest close, then moves to the target position at that close.
function paperStep(state, latest, targets, cfg = TREND_CONFIG, nowIso = new Date().toISOString()) {
  const next = state && state.sleeves ? JSON.parse(JSON.stringify(state)) : newPaperState(cfg, nowIso);
  const log = [];
  for (const coin of cfg.coins) {
    const s = next.sleeves[coin];
    const price = Number(latest[coin]);
    if (!(price > 0)) continue;
    if (s.held && s.lastPrice > 0) s.equity *= price / s.lastPrice;
    const want = targets[coin] ? 1 : 0;
    if (want !== s.held) {
      s.equity *= 1 - cfg.costPerSide;
      log.push({ at: nowIso, coin, side: want ? "AL" : "SAT", price, equity: round2(s.equity) });
      s.held = want;
    }
    s.lastPrice = price;
  }
  next.updatedAt = nowIso;
  next.equity = round2(cfg.coins.reduce((a, c) => a + next.sleeves[c].equity, 0));
  next.trades = (next.trades || []).concat(log).slice(-500);
  return { state: next, log };
}

function newPaperState(cfg = TREND_CONFIG, nowIso = new Date().toISOString(), capital = 1000) {
  const sleeves = {};
  for (const coin of cfg.coins) sleeves[coin] = { equity: capital / cfg.coins.length, held: 0, lastPrice: 0 };
  return { startedAt: nowIso, startCapital: capital, updatedAt: nowIso, equity: capital, sleeves, trades: [] };
}

function round2(x) {
  return Number(x.toFixed(2));
}

module.exports = { TREND_CONFIG, ema, trendSignals, backtestTrend, paperStep, newPaperState };
