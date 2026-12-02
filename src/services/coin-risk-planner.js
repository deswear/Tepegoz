"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

// Public market data only. This module never reads API keys and never sends orders.
class CoinRiskPlanner {
  static FEE_PER_SIDE = 0.001;
  // Bracket endpoint was geo-blocked. 1% MMR is a conservative stand-in so the
  // stop stays before liquidation even if the real tier is a bit higher than 0.4%.
  static MMR = 0.01;
  static LIQ_BUFFER_PCT = 0.25;
  static LIQ_STOP_RATIO = 0.75;
  static DAILY_LOSS_PCT = 3;
  static MAX_OPEN_POSITIONS = 1;
  static WINDOW = 55;
  static SEED = 20261126;

  static GRID = {
    leverages: [1, 2, 3, 5, 8, 10],
    stopLossPcts: [0.45, 0.7, 0.85, 1.2, 1.8, 2.5],
    takeProfitPcts: [0.9, 1.35, 2.0, 3.0],
    marginFractions: [0.35, 0.5, 0.7],
    modes: ["auto", "agresif"],
  };

  static liquidationDistancePct(leverage, mmr = CoinRiskPlanner.MMR) {
    const lev = Number(leverage);
    const m = Number(mmr);
    if (!(lev >= 1) || !(m >= 0) || m >= 1 / lev) return 0;
    return (1 / lev - m) * 100;
  }

  static liquidationPrice(entry, leverage, mmr = CoinRiskPlanner.MMR) {
    const dist = CoinRiskPlanner.liquidationDistancePct(leverage, mmr) / 100;
    const px = Number(entry);
    if (!(px > 0) || !(dist > 0)) return 0;
    return px * (1 - dist);
  }

  static maxStopPct(leverage, mmr = CoinRiskPlanner.MMR) {
    const liq = CoinRiskPlanner.liquidationDistancePct(leverage, mmr);
    const room = Math.min(liq * CoinRiskPlanner.LIQ_STOP_RATIO, liq - CoinRiskPlanner.LIQ_BUFFER_PCT);
    // Dust from floating point must not count as a real stop in front of liquidation.
    if (!(room >= 0.3)) return 0;
    return Number(room.toFixed(4));
  }

  static planProtectiveStop(entry, leverage, stopPct, mmr = CoinRiskPlanner.MMR) {
    const liqDist = CoinRiskPlanner.liquidationDistancePct(leverage, mmr);
    const maxStop = CoinRiskPlanner.maxStopPct(leverage, mmr);
    const requested = Number(stopPct);
    const used = Math.min(Number.isFinite(requested) && requested > 0 ? requested : maxStop, maxStop);
    const px = Number(entry);
    const stopPrice = px > 0 ? px * (1 - used / 100) : 0;
    const liqPrice = CoinRiskPlanner.liquidationPrice(px, leverage, mmr);
    const ok = px > 0 && used > 0 && stopPrice > liqPrice && used < liqDist - 1e-9;
    return {
      ok,
      stopPct: Number(used.toFixed(4)),
      stopPrice: Number(stopPrice.toFixed(8)),
      liqPrice: Number(liqPrice.toFixed(8)),
      liquidationDistancePct: Number(liqDist.toFixed(4)),
    };
  }

  static worstCaseLossPct(marginFraction, leverage, stopPct, feePerSide = CoinRiskPlanner.FEE_PER_SIDE) {
    return marginFraction * leverage * (stopPct + feePerSide * 2 * 100);
  }

  static clientOrderId(symbol, side, salt) {
    const prefix = side === "SELL" ? "s" : side === "STOP" ? "t" : "b";
    const digest = crypto.createHash("sha256").update(`${side}|${symbol}|${salt}`).digest("hex").slice(0, 28);
    return (prefix + digest).slice(0, 36);
  }

  static reduceOnlyQuantity(positionQty, freeQty) {
    const pos = Number(positionQty);
    const free = Number(freeQty);
    if (!(pos > 0)) return { action: "drop", quantity: 0 };
    if (Number.isFinite(free) && free <= 0) return { action: "hold", quantity: 0 };
    const cap = Number.isFinite(free) ? Math.min(pos, free) : pos;
    return { action: cap > 0 ? "sell" : "hold", quantity: cap };
  }

  static haltActive(state, nowMs) {
    return Number(state && state.riskHaltUntil) > Number(nowMs);
  }

  static noteRealizedLoss(state, pnl, equity, nowMs) {
    const now = Number(nowMs) || Date.now();
    const day = new Date(now).toISOString().slice(0, 10);
    if (!state.dailyRisk || state.dailyRisk.day !== day) {
      state.dailyRisk = { day, grossLoss: 0, startEquity: Number(equity) || 0 };
    }
    if (!(state.dailyRisk.startEquity > 0) && equity > 0) state.dailyRisk.startEquity = Number(equity);
    if (pnl < 0) {
      state.dailyRisk.grossLoss = Number((state.dailyRisk.grossLoss + -pnl).toFixed(4));
    }
    const limit = state.dailyRisk.startEquity * (CoinRiskPlanner.DAILY_LOSS_PCT / 100);
    const halted = limit > 0 && state.dailyRisk.grossLoss >= limit - 1e-9;
    if (halted) {
      const nextMidnight = Date.parse(`${day}T00:00:00.000Z`) + 86400000;
      state.riskHaltUntil = nextMidnight;
      state.riskHaltReason = "daily_loss";
    }
    return {
      halted,
      grossLoss: state.dailyRisk.grossLoss,
      limit: Number(limit.toFixed(4)),
      haltUntil: state.riskHaltUntil || 0,
    };
  }

  static assessEntry(input) {
    const price = Number(input.price);
    const leverage = Number(input.leverage) || 1;
    const marginFraction = Number(input.marginFraction);
    const equity = Number(input.equity);
    const openPositions = Number(input.openPositions) || 0;
    if (!(price > 0)) return { ok: false, code: "price_unavailable", reason: "Canli fiyat yok." };
    if (openPositions >= CoinRiskPlanner.MAX_OPEN_POSITIONS) {
      return { ok: false, code: "max_positions", reason: "Azami acik pozisyon doldu." };
    }
    if (input.sameSymbolOpen) {
      return { ok: false, code: "position_exists", reason: "Bu coinde pozisyon zaten acik." };
    }
    if (CoinRiskPlanner.haltActive({ riskHaltUntil: input.riskHaltUntil }, input.nowMs || Date.now())) {
      return { ok: false, code: "daily_loss_halt", reason: "Gunluk zarar kilidi acik." };
    }
    const stop = CoinRiskPlanner.planProtectiveStop(price, leverage, input.stopPct);
    if (!stop.ok) {
      return { ok: false, code: "liquidation_distance", reason: "Stop likidasyon fiyatindan once degil.", ...stop };
    }
    const worstPct = CoinRiskPlanner.worstCaseLossPct(marginFraction, leverage, stop.stopPct);
    const dayStart = Number(input.dayStartEquity) > 0 ? Number(input.dayStartEquity) : equity;
    const budget = dayStart * (CoinRiskPlanner.DAILY_LOSS_PCT / 100);
    const already = Number(input.dayGrossLoss) || 0;
    const worstQuote = equity * (worstPct / 100);
    if (!(equity > 0) || !(marginFraction > 0)) {
      return { ok: false, code: "max_loss_per_trade", reason: "Kasa veya marjin gecersiz." };
    }
    if (already >= budget - 1e-9) {
      return { ok: false, code: "daily_loss_halt", reason: "Gunluk zarar limiti doldu." };
    }
    if (worstQuote > budget - already + 1e-8) {
      return { ok: false, code: "max_loss_per_trade", reason: "Islem basi zarar gunluk limiti asiyor." };
    }
    return { ok: true, code: "ok", ...stop, worstCaseLossPct: Number(worstPct.toFixed(4)), dailyBudget: Number(budget.toFixed(4)) };
  }

  static shouldExit(input) {
    const entry = Number(input.entry);
    const stopPrice = Number(input.stopPrice);
    const liqPrice = Number(input.liqPrice);
    const tpPrice = Number(input.tpPrice);
    const open = Number(input.open || input.price);
    const low = Number(input.low || input.price);
    const high = Number(input.high || input.price);
    if (!(entry > 0)) return { exit: false };
    if (liqPrice > 0 && (open <= liqPrice || low <= liqPrice)) {
      return { exit: true, code: "liquidation", price: Math.min(open, liqPrice) };
    }
    if (stopPrice > 0 && (open <= stopPrice || low <= stopPrice)) {
      return { exit: true, code: "stop_loss", price: open <= stopPrice ? open : stopPrice };
    }
    if (tpPrice > 0 && high >= tpPrice) {
      return { exit: true, code: "take_profit", price: open >= tpPrice ? open : tpPrice };
    }
    return { exit: false };
  }

  static unzipFirst(buf) {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (b.length < 30 || b.readUInt32LE(0) !== 0x04034b50) throw new Error("Not a zip");
    const method = b.readUInt16LE(8);
    const compSize = b.readUInt32LE(18);
    const nameLen = b.readUInt16LE(26);
    const extraLen = b.readUInt16LE(28);
    const start = 30 + nameLen + extraLen;
    const slice = b.subarray(start, start + compSize);
    if (method === 0) return slice;
    if (method === 8) return zlib.inflateRawSync(slice);
    throw new Error("Unsupported zip method " + method);
  }

  static parseKlineCsv(text) {
    const src = Buffer.isBuffer(text) ? text.toString("utf8") : String(text || "");
    const lines = src.split("\n");
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      const c0 = line.charCodeAt(0);
      if (c0 < 48 || c0 > 57) continue;
      const p = line.split(",");
      if (p.length < 6) continue;
      const ts = +p[0];
      if (!Number.isFinite(ts)) continue;
      out.push([ts, +p[1], +p[2], +p[3], +p[4], +p[5]]);
    }
    return out;
  }

  static mergeBars(chunks) {
    const map = new Map();
    for (let c = 0; c < chunks.length; c++) {
      const chunk = chunks[c];
      for (let i = 0; i < chunk.length; i++) map.set(chunk[i][0], chunk[i]);
    }
    const out = Array.from(map.values());
    out.sort((a, b) => a[0] - b[0]);
    return out;
  }

  static async fetchSpotKlines(symbol, options = {}) {
    const fetchFn = options.fetchImpl || globalThis.fetch;
    const want = Math.max(100, Number(options.bars) || 28800);
    const pages = [];
    let endTime = 0;
    let guard = 0;
    while (guard < 80) {
      guard += 1;
      let url = `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=3m&limit=1000`;
      if (endTime) url += `&endTime=${endTime}`;
      const res = await fetchFn(url);
      if (!res.ok) {
        const body = typeof res.text === "function" ? await res.text() : "";
        throw new Error(`spot kline ${symbol} HTTP ${res.status} ${String(body).slice(0, 140)}`);
      }
      const batch = await res.json();
      if (!Array.isArray(batch) || !batch.length) break;
      pages.unshift(batch);
      const got = pages.reduce((n, p) => n + p.length, 0);
      const first = batch[0][0];
      if (batch.length < 1000 || got >= want || (endTime && first >= endTime)) break;
      endTime = first - 1;
    }
    const bars = CoinRiskPlanner.mergeBars(pages.map((batch) => batch.map((k) => [k[0], +k[1], +k[2], +k[3], +k[4], +k[5]])));
    return bars.slice(-want);
  }

  static async fetchZipBars(url, fetchFn) {
    const res = await fetchFn(url);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return CoinRiskPlanner.parseKlineCsv(CoinRiskPlanner.unzipFirst(buf));
  }

  static async fetchFuturesKlines(symbol, options = {}) {
    const fetchFn = options.fetchImpl || globalThis.fetch;
    const now = options.now ? new Date(options.now) : new Date();
    const months = options.months || CoinRiskPlanner.recentMonths(now, 3);
    const days = options.days || CoinRiskPlanner.recentDays(now, now.getUTCMonth(), now.getUTCFullYear());
    const chunks = [];
    for (let i = 0; i < months.length; i++) {
      const month = months[i];
      const url = `https://data.binance.vision/data/futures/um/monthly/klines/${symbol}/3m/${symbol}-3m-${month}.zip`;
      const bars = await CoinRiskPlanner.fetchZipBars(url, fetchFn);
      if (bars && bars.length) chunks.push(bars);
    }
    for (let i = 0; i < days.length; i++) {
      const day = days[i];
      const url = `https://data.binance.vision/data/futures/um/daily/klines/${symbol}/3m/${symbol}-3m-${day}.zip`;
      const bars = await CoinRiskPlanner.fetchZipBars(url, fetchFn);
      if (bars && bars.length) chunks.push(bars);
    }
    return CoinRiskPlanner.mergeBars(chunks);
  }

  static recentMonths(now, count) {
    const out = [];
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    d.setUTCMonth(d.getUTCMonth() - 1);
    for (let i = 0; i < count; i++) {
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, "0");
      out.unshift(`${y}-${m}`);
      d.setUTCMonth(d.getUTCMonth() - 1);
    }
    return out;
  }

  static recentDays(now, monthIndex, year) {
    const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));
    const out = [];
    if (last.getUTCFullYear() !== year || last.getUTCMonth() !== monthIndex) return out;
    for (let day = 1; day <= last.getUTCDate(); day++) {
      const m = String(monthIndex + 1).padStart(2, "0");
      const dd = String(day).padStart(2, "0");
      out.push(`${year}-${m}-${dd}`);
    }
    return out;
  }

  static cacheFile(cacheDir, symbol, market) {
    return path.join(cacheDir, `${symbol}-${market}-3m.json`);
  }

  static readCache(cacheDir, symbol, market, maxAgeMs) {
    if (!cacheDir) return null;
    const file = CoinRiskPlanner.cacheFile(cacheDir, symbol, market);
    if (!fs.existsSync(file)) return null;
    const age = Date.now() - fs.statSync(file).mtimeMs;
    if (maxAgeMs && age > maxAgeMs) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || !Array.isArray(parsed.bars) || parsed.bars.length < 100) return null;
    return parsed.bars;
  }

  static writeCache(cacheDir, symbol, market, bars) {
    fs.mkdirSync(cacheDir, { recursive: true });
    const file = CoinRiskPlanner.cacheFile(cacheDir, symbol, market);
    fs.writeFileSync(file, JSON.stringify({ symbol, market, savedAt: new Date().toISOString(), bars }));
    return file;
  }

  static buildSignals(bars, signalFn, mode) {
    const n = bars.length;
    const out = new Uint8Array(n);
    const win = CoinRiskPlanner.WINDOW;
    for (let i = win - 1; i < n; i++) {
      const window = bars.slice(i - win + 1, i + 1);
      const hit = signalFn(window, mode);
      if (hit) out[i] = 1;
    }
    return out;
  }

  static replay(bars, signals, cfg) {
    const leverage = Number(cfg.leverage);
    const stopPct = Number(cfg.stopPct);
    const tpPct = Number(cfg.tpPct);
    const marginFraction = Number(cfg.marginFraction);
    const feeRate = Number.isFinite(Number(cfg.feeRate)) ? Number(cfg.feeRate) : CoinRiskPlanner.FEE_PER_SIDE;
    const dailyLossPct = Number.isFinite(Number(cfg.dailyLossPct)) ? Number(cfg.dailyLossPct) : CoinRiskPlanner.DAILY_LOSS_PCT;
    const mmr = Number.isFinite(Number(cfg.mmr)) ? Number(cfg.mmr) : CoinRiskPlanner.MMR;
    const initialEquity = Number(cfg.initialEquity) || 5000;
    const start = Math.max(0, Number(cfg.start) || 0);
    const end = Math.min(bars.length, Number(cfg.end) || bars.length);
    const stopPlan = CoinRiskPlanner.planProtectiveStop(100, leverage, stopPct, mmr);
    if (!stopPlan.ok) return { ok: false, code: "liquidation_distance" };
    const worstPct = CoinRiskPlanner.worstCaseLossPct(marginFraction, leverage, stopPlan.stopPct, feeRate);
    if (!(worstPct > 0) || worstPct > dailyLossPct + 1e-8) return { ok: false, code: "max_loss_per_trade", worstPct };
    const stopDist = stopPlan.stopPct / 100;
    const tpDist = tpPct / 100;
    const liqDist = stopPlan.liquidationDistancePct / 100;

    let cash = initialEquity;
    let pos = null;
    let day = -1;
    let dayStart = cash;
    let dayRealized = 0;
    let halt = false;
    let liquidations = 0;
    let trades = 0;
    let wins = 0;
    let grossWin = 0;
    let grossLoss = 0;
    let killDays = 0;
    let peak = cash;
    let maxDd = 0;
    const tradePnls = cfg.collect ? [] : null;

    const mark = (eq) => {
      if (eq > peak) peak = eq;
      if (peak > 0) {
        const dd = ((peak - eq) / peak) * 100;
        if (dd > maxDd) maxDd = dd;
      }
    };

    const closePos = (exitPx, reason) => {
      let tradePnl;
      if (reason === "liq") {
        tradePnl = -(pos.margin + pos.entryFee);
        liquidations += 1;
        dayRealized += -pos.margin;
      } else {
        const gross = pos.notional * (exitPx / pos.entry - 1);
        const exitFee = pos.notional * feeRate;
        cash += pos.margin + gross - exitFee;
        tradePnl = gross - exitFee - pos.entryFee;
        dayRealized += gross - exitFee;
      }
      trades += 1;
      if (tradePnl > 0) {
        wins += 1;
        grossWin += tradePnl;
      } else if (tradePnl < 0) grossLoss += -tradePnl;
      if (tradePnls) tradePnls.push(tradePnl);
      const budget = dayStart * (dailyLossPct / 100);
      if (!halt && dayRealized <= -budget) {
        halt = true;
        killDays += 1;
      }
      mark(cash);
      pos = null;
    };

    for (let i = start; i < end; i++) {
      const bar = bars[i];
      const dayKey = Math.floor(bar[0] / 86400000);
      if (dayKey !== day) {
        day = dayKey;
        dayStart = pos ? cash + pos.margin + pos.notional * (bar[1] / pos.entry - 1) : cash;
        dayRealized = 0;
        halt = false;
      }
      if (!pos && i > start && signals[i - 1] && !halt && i >= CoinRiskPlanner.WINDOW) {
        const equity = cash;
        const margin = equity * marginFraction;
        const notional = margin * leverage;
        const entryFee = notional * feeRate;
        const planned = notional * (stopDist + 2 * feeRate);
        const budget = dayStart * (dailyLossPct / 100);
        if (dayRealized - planned < -budget - 1e-8) {
          if (!halt) {
            halt = true;
            killDays += 1;
          }
        } else if (cash >= margin + entryFee) {
          cash -= margin + entryFee;
          dayRealized -= entryFee;
          pos = { entry: bar[1], margin, notional, entryFee };
        }
      }
      if (pos) {
        const stopPx = pos.entry * (1 - stopDist);
        const liqPx = pos.entry * (1 - liqDist);
        const tpPx = pos.entry * (1 + tpDist);
        const open = bar[1];
        const high = bar[2];
        const low = bar[3];
        if (open <= liqPx || low <= liqPx) closePos(Math.min(open, liqPx), "liq");
        else if (open <= stopPx || low <= stopPx) closePos(open <= stopPx ? open : stopPx, "sl");
        else if (high >= tpPx) closePos(open >= tpPx ? open : tpPx, "tp");
        else mark(cash + pos.margin + pos.notional * (low / pos.entry - 1));
      } else mark(cash);
    }
    if (pos) {
      const last = bars[Math.max(start, end - 1)];
      closePos(last[4], "flatten");
    }
    const net = cash - initialEquity;
    const lossDenom = grossLoss > 0 ? grossLoss : 0;
    return {
      ok: true,
      netPnl: Number(net.toFixed(2)),
      netPnlPct: Number(((net / initialEquity) * 100).toFixed(3)),
      finalEquity: Number(cash.toFixed(2)),
      trades,
      wins,
      losses: trades - wins,
      winRatePct: trades ? Number(((wins / trades) * 100).toFixed(1)) : 0,
      liquidations,
      maxDrawdownPct: Number(maxDd.toFixed(3)),
      profitFactor: lossDenom > 0 ? Number((grossWin / lossDenom).toFixed(3)) : grossWin > 0 ? 99 : 0,
      killDays,
      worstCaseLossPct: Number(worstPct.toFixed(3)),
      stopPct: stopPlan.stopPct,
      tradePnls,
    };
  }

  static choose(bars, signalsByMode, options = {}) {
    const grid = options.grid || CoinRiskPlanner.GRID;
    const minIs = Number.isFinite(Number(options.minIsTrades)) ? Number(options.minIsTrades) : 8;
    const minOos = Number.isFinite(Number(options.minOosTrades)) ? Number(options.minOosTrades) : 3;
    const maxLev = Number(options.maxLeverage) || grid.leverages[grid.leverages.length - 1];
    const split = Math.floor(bars.length * 0.7);
    const initialEquity = Number(options.initialEquity) || 5000;
    let best = null;
    let bestTradable = null;
    const consider = (bucket, row) => {
      if (!bucket || row.is.netPnlPct > bucket.is.netPnlPct + 1e-9) return row;
      if (Math.abs(row.is.netPnlPct - bucket.is.netPnlPct) <= 1e-9 && row.leverage < bucket.leverage) return row;
      return bucket;
    };
    for (let m = 0; m < grid.modes.length; m++) {
      const mode = grid.modes[m];
      const signals = signalsByMode[mode];
      if (!signals) continue;
      for (let li = 0; li < grid.leverages.length; li++) {
        const leverage = grid.leverages[li];
        for (let si = 0; si < grid.stopLossPcts.length; si++) {
          const stopPct = grid.stopLossPcts[si];
          const stop = CoinRiskPlanner.planProtectiveStop(100, leverage, stopPct);
          if (!stop.ok) continue;
          for (let mi = 0; mi < grid.marginFractions.length; mi++) {
            const marginFraction = grid.marginFractions[mi];
            const worst = CoinRiskPlanner.worstCaseLossPct(marginFraction, leverage, stop.stopPct);
            if (worst > CoinRiskPlanner.DAILY_LOSS_PCT + 1e-8) continue;
            for (let ti = 0; ti < grid.takeProfitPcts.length; ti++) {
              const tpPct = grid.takeProfitPcts[ti];
              if (tpPct < stop.stopPct + 0.25) continue;
              const is = CoinRiskPlanner.replay(bars, signals, {
                start: 0,
                end: split,
                leverage,
                stopPct: stop.stopPct,
                tpPct,
                marginFraction,
                initialEquity,
              });
              if (!is.ok || is.liquidations > 0 || is.trades < minIs) continue;
              const row = { mode, leverage, stopPct: stop.stopPct, tpPct, marginFraction, is, signals };
              best = consider(best, row);
              if (leverage <= maxLev) bestTradable = consider(bestTradable, row);
            }
          }
        }
      }
    }
    if (!bestTradable) {
      return { ok: false, trade: false, reason: "no_safe_in_sample", split, bars: bars.length };
    }
    const oos = CoinRiskPlanner.replay(bars, bestTradable.signals, {
      start: split,
      end: bars.length,
      leverage: bestTradable.leverage,
      stopPct: bestTradable.stopPct,
      tpPct: bestTradable.tpPct,
      marginFraction: bestTradable.marginFraction,
      initialEquity,
    });
    const full = CoinRiskPlanner.replay(bars, bestTradable.signals, {
      start: 0,
      end: bars.length,
      leverage: bestTradable.leverage,
      stopPct: bestTradable.stopPct,
      tpPct: bestTradable.tpPct,
      marginFraction: bestTradable.marginFraction,
      initialEquity,
      collect: true,
    });
    const trade = Boolean(oos.ok && oos.liquidations === 0 && oos.netPnlPct >= 0 && oos.trades >= minOos && full.liquidations === 0);
    return {
      ok: true,
      trade,
      reason: trade ? "oos_non_negative" : "oos_or_sample_failed",
      split,
      bars: bars.length,
      candidate: {
        strategyMode: bestTradable.mode,
        leverage: bestTradable.leverage,
        stopLossPct: bestTradable.stopPct,
        takeProfitPct: bestTradable.tpPct,
        marginFraction: bestTradable.marginFraction,
      },
      simulatedBest: best
        ? {
            strategyMode: best.mode,
            leverage: best.leverage,
            stopLossPct: best.stopPct,
            takeProfitPct: best.tpPct,
            marginFraction: best.marginFraction,
            inSampleNetPnlPct: best.is.netPnlPct,
          }
        : null,
      inSample: summarizeRun(bestTradable.is),
      outOfSample: summarizeRun(oos),
      fullSample: summarizeRun(full),
      sharpeProxy: sharpe(full.tradePnls, initialEquity),
    };
  }

  static monteCarlo(bars, signalFn, mode, config, options = {}) {
    const paths = Number(options.paths) || 0;
    if (!paths) return { paths: 0, liqRate: 0, p05: 0, p50: 0, p95: 0 };
    const pathBars = Math.min(bars.length, Number(options.pathBars) || 400);
    const blockLen = Number(options.blockLen) || 20;
    const rng = mulberry32(Number(options.seed) || CoinRiskPlanner.SEED);
    const n = bars.length;
    const nBlocks = Math.max(1, Math.floor(n / blockLen));
    const pnls = [];
    let liqPaths = 0;
    for (let p = 0; p < paths; p++) {
      const path = new Array(pathBars);
      let origin = Math.floor(rng() * (n - 1));
      let lastClose = bars[origin][4];
      let filled = 0;
      let guard = 0;
      while (filled < pathBars && guard < pathBars * 2) {
        guard += 1;
        const b0 = Math.floor(rng() * nBlocks) * blockLen;
        const srcOpen = bars[b0][1] || lastClose;
        const scale = lastClose / srcOpen;
        for (let j = 0; j < blockLen && filled < pathBars; j++) {
          const src = bars[b0 + j];
          const close = src[4] * scale;
          path[filled] = [1_700_000_000_000 + filled * 180_000, src[1] * scale, src[2] * scale, src[3] * scale, close, src[5]];
          filled += 1;
          lastClose = close;
        }
      }
      const signals = CoinRiskPlanner.buildSignals(path, signalFn, mode);
      const sim = CoinRiskPlanner.replay(path, signals, {
        leverage: config.leverage,
        stopPct: config.stopLossPct,
        tpPct: config.takeProfitPct,
        marginFraction: config.marginFraction,
        initialEquity: config.initialEquity || 5000,
      });
      if (!sim.ok || sim.liquidations > 0) liqPaths += 1;
      pnls.push(sim.ok ? sim.netPnlPct : -100);
    }
    pnls.sort((a, b) => a - b);
    const at = (q) => pnls[Math.min(pnls.length - 1, Math.max(0, Math.floor(q * (pnls.length - 1))))];
    return {
      paths,
      blockBars: blockLen,
      pathBars,
      liqRate: Number((liqPaths / paths).toFixed(3)),
      p05: Number(at(0.05).toFixed(3)),
      p50: Number(at(0.5).toFixed(3)),
      p95: Number(at(0.95).toFixed(3)),
    };
  }

  static async prepareSymbol(symbol, options) {
    const market = options.market || (String(symbol).endsWith("USDT") ? "futures-um" : "spot");
    const cacheDir = options.cacheDir;
    const maxAgeMs = Number.isFinite(Number(options.maxAgeMs)) ? Number(options.maxAgeMs) : 12 * 60 * 60 * 1000;
    let bars = !options.refresh && cacheDir ? CoinRiskPlanner.readCache(cacheDir, symbol, market, maxAgeMs) : null;
    let source = market;
    if (!bars) {
      if (market === "futures-um") {
        bars = await CoinRiskPlanner.fetchFuturesKlines(symbol, options);
        if (!bars || bars.length < CoinRiskPlanner.WINDOW * 4) {
          bars = await CoinRiskPlanner.fetchSpotKlines(symbol, options);
          source = "spot-fallback";
        }
      } else {
        bars = await CoinRiskPlanner.fetchSpotKlines(symbol, options);
        source = "spot";
      }
      if (cacheDir && bars && bars.length) CoinRiskPlanner.writeCache(cacheDir, symbol, source, bars);
    }
    if (!bars || bars.length < CoinRiskPlanner.WINDOW * 4) {
      return { symbol, market: source, trade: false, reason: "not_enough_klines", bars: bars ? bars.length : 0 };
    }
    const maxLeverage = source === "futures-um" ? options.maxLeverage || 10 : 1;
    const modes = (options.grid && options.grid.modes) || CoinRiskPlanner.GRID.modes;
    const signalsByMode = {};
    for (let i = 0; i < modes.length; i++) {
      signalsByMode[modes[i]] = CoinRiskPlanner.buildSignals(bars, options.signalFn, modes[i]);
    }
    const chosen = CoinRiskPlanner.choose(bars, signalsByMode, {
      grid: options.grid,
      maxLeverage,
      minIsTrades: options.minIsTrades,
      minOosTrades: options.minOosTrades,
      initialEquity: options.initialEquity,
    });
    let applied = chosen.candidate || null;
    let monte = null;
    if (applied && options.signalFn && options.mcPaths !== 0) {
      monte = CoinRiskPlanner.monteCarlo(bars, options.signalFn, applied.strategyMode, {
        leverage: applied.leverage,
        stopLossPct: applied.stopLossPct,
        takeProfitPct: applied.takeProfitPct,
        marginFraction: applied.marginFraction,
        initialEquity: options.initialEquity || 5000,
      }, {
        paths: Number.isFinite(Number(options.mcPaths)) ? Number(options.mcPaths) : 40,
        pathBars: options.mcPathBars || 400,
        blockLen: 20,
        seed: CoinRiskPlanner.hashSeed(symbol),
      });
      if (monte.liqRate > 0 && applied.leverage > 1) {
        applied = {
          ...applied,
          leverage: 1,
          stopLossPct: Math.min(applied.stopLossPct, CoinRiskPlanner.maxStopPct(1)),
        };
        const split = chosen.split;
        const signals = signalsByMode[applied.strategyMode];
        const oos = CoinRiskPlanner.replay(bars, signals, {
          start: split,
          end: bars.length,
          leverage: 1,
          stopPct: applied.stopLossPct,
          tpPct: applied.takeProfitPct,
          marginFraction: applied.marginFraction,
          initialEquity: options.initialEquity || 5000,
        });
        chosen.outOfSample = summarizeRun(oos);
        chosen.trade = Boolean(oos.ok && oos.liquidations === 0 && oos.netPnlPct >= 0 && oos.trades >= (options.minOosTrades || 3));
        monte = CoinRiskPlanner.monteCarlo(bars, options.signalFn, applied.strategyMode, {
          leverage: 1,
          stopLossPct: applied.stopLossPct,
          takeProfitPct: applied.takeProfitPct,
          marginFraction: applied.marginFraction,
        }, { paths: 20, pathBars: 300, seed: CoinRiskPlanner.hashSeed(symbol) + 1 });
        chosen.reason = chosen.trade ? "leverage_stepped_down_mc" : "mc_liq_rejected";
      } else if (monte.liqRate > 0) {
        chosen.trade = false;
        chosen.reason = "mc_liq_rejected";
      }
    }
    const stop = applied
      ? CoinRiskPlanner.planProtectiveStop(100, applied.leverage, applied.stopLossPct)
      : { ok: false, liquidationDistancePct: 0, stopPct: 0 };
    let baseline = null;
    if (typeof options.baselineFn === "function") {
      const asKlines = bars.map((b) => [b[0], String(b[1]), String(b[2]), String(b[3]), String(b[4]), String(b[5])]);
      baseline = {
        auto: compactBaseline(options.baselineFn(asKlines, "enhanced", { symbol, strategyMode: "auto", initialCapital: 5000, feePct: 0.1 })),
        agresif: compactBaseline(options.baselineFn(asKlines, "enhanced", { symbol, strategyMode: "agresif", initialCapital: 5000, feePct: 0.1 })),
      };
    }
    const fixedStop = 0.85;
    const fixedTp = 1.35;
    let fixedReplay = null;
    if (signalsByMode.auto) {
      fixedReplay = CoinRiskPlanner.replay(bars, signalsByMode.auto, {
        leverage: 1,
        stopPct: fixedStop,
        tpPct: fixedTp,
        marginFraction: 0.5,
        initialEquity: options.initialEquity || 5000,
      });
    }
    const autoNet = baseline && baseline.auto ? Number(baseline.auto.netPnlPct) : null;
    const fixedNet = fixedReplay && fixedReplay.ok ? fixedReplay.netPnlPct : null;
    const autoLessBad = Number.isFinite(autoNet) && Number.isFinite(fixedNet) && autoNet > fixedNet;
    const exitMode = autoLessBad ? "auto" : "fixed";
    // Automatic buys only for coins whose adopted exit made money on the saved real klines.
    const profitable = Number.isFinite(fixedNet) && fixedNet > 0;
    const adoptedStop = CoinRiskPlanner.planProtectiveStop(100, 1, fixedStop);
    return {
      symbol,
      market: source,
      bars: bars.length,
      from: new Date(bars[0][0]).toISOString(),
      to: new Date(bars[bars.length - 1][0]).toISOString(),
      trade: profitable,
      reason: !profitable
        ? "real_klines_net_loss"
        : autoLessBad ? "auto_default_less_loss_than_fixed" : "fixed_stop_less_loss_than_auto",
      exitMode,
      strategyMode: "auto",
      leverage: 1,
      marginFraction: 0.5,
      stopLossPct: adoptedStop.ok ? adoptedStop.stopPct : fixedStop,
      takeProfitPct: fixedTp,
      liquidationDistancePct: adoptedStop.liquidationDistancePct || CoinRiskPlanner.liquidationDistancePct(1),
      stopBeforeLiquidation: true,
      worstCaseLossPct: CoinRiskPlanner.worstCaseLossPct(0.5, 1, adoptedStop.ok ? adoptedStop.stopPct : fixedStop),
      fixedReplay: fixedReplay && fixedReplay.ok ? summarizeRun(fixedReplay) : null,
      candidate: chosen.candidate || null,
      simulatedBest: chosen.simulatedBest || null,
      inSample: chosen.inSample || null,
      outOfSample: chosen.outOfSample || null,
      fullSample: chosen.fullSample || null,
      sharpeProxy: chosen.sharpeProxy || 0,
      monteCarlo: monte,
      baseline,
    };
  }

  static hashSeed(symbol) {
    let h = CoinRiskPlanner.SEED;
    const s = String(symbol);
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return h >>> 0;
  }

  static readPlans(filePath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!parsed || typeof parsed !== "object") return { coins: {} };
      if (!parsed.coins) parsed.coins = {};
      return parsed;
    } catch {
      return { coins: {} };
    }
  }
}

function summarizeRun(run) {
  if (!run || !run.ok) return { ok: false };
  return {
    netPnl: run.netPnl,
    netPnlPct: run.netPnlPct,
    trades: run.trades,
    wins: run.wins,
    losses: run.losses,
    winRatePct: run.winRatePct,
    liquidations: run.liquidations,
    maxDrawdownPct: run.maxDrawdownPct,
    profitFactor: run.profitFactor,
    killDays: run.killDays,
  };
}

function sharpe(pnls, equity) {
  if (!pnls || pnls.length < 2) return 0;
  const rets = pnls.map((p) => (p / equity) * 100);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  const sd = Math.sqrt(variance);
  if (sd < 1e-9) return mean > 0 ? 5 : 0;
  return Number(Math.max(-20, Math.min(20, mean / sd)).toFixed(3));
}

function compactBaseline(sim) {
  if (!sim) return null;
  return {
    netPnl: sim.netPnl,
    netPnlPct: sim.netPnlPct,
    trades: sim.totalTrades,
    winRatePct: sim.winRatePct,
    maxDrawdownPct: sim.maxDrawdownPct,
    profitFactor: sim.profitFactor,
    sharpeProxy: sim.journalMetrics ? sim.journalMetrics.sharpeProxy : 0,
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

module.exports = { CoinRiskPlanner };
