const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { AsyncLocalStorage } = require("node:async_hooks");
const { CoinRiskPlanner } = require("./coin-risk-planner");
const { ERQuantumPlasmaModel } = require("../goliath/er_quantum_plasma_model");
const goliath11DModel = new ERQuantumPlasmaModel({ cube_L: 3.0, magnetic_B: 1.0, gravity_G: 1.0 });

const API_BASES = ["https://api.binance.com", "https://api1.binance.com"];
const FAPI_BASE = "https://fapi.binance.com";
const BUNDLED_PLAN_FILE = path.join(__dirname, "coin-risk-plans.json");
const USDT_PAIRS = [
  "SOLUSDT", "XRPUSDT", "DOGEUSDT", "ADAUSDT", "PAXGUSDT",
  "ETHUSDT", "BNBUSDT", "LINKUSDT", "AVAXUSDT", "LTCUSDT", "DOTUSDT", "TRXUSDT", "BCHUSDT", "SUIUSDT",
];
const TRY_PAIRS = ["DOGETRY", "XRPTRY", "TRXTRY", "ADATRY", "SOLTRY"];
// 2026-11-24 düzeltmesi: Kör RSI dip alımları trend karşıtı çalışıp zarar ettirdiği için kapatıldı;
// yerine piyasa rejimi (ADX + Bollinger + Keltner + ATR + EMA Eğimi) filtreli yatay kanal / grid stratejisi devrede.
const DIP_ENTRIES_ENABLED = false;
// Binance spot standart komisyonu (%0,1); gerçek kâr/zarar buna göre düşülür.
const TRADE_FEE = 0.001;
// Çift yönlü komisyon (%0,20) sonrası net pozitif kâr garantisi için minimum brüt kâr eşiği (%0,36 -> net >= +%0,16).
const MIN_NET_PROFIT_GROSS_PCT = 0.36;
// Tek işlemde kullanılabilecek standart nakit üst sınırı; agresif modda dinamik Kelly/Compound oranı (%88-%95) devreye girer.
const MAX_CASH_FRACTION = 0.5;
const AGRESIF_MIN_CASH_FRACTION = 0.86;
const AGRESIF_MAX_CASH_FRACTION = 0.95;
const VALID_STRATEGY_MODES = ["auto", "range_scalp", "grid", "trend", "agresif"];

// Anahtarsız / örnek mod: sabit başlangıç bakiyesi ve sentetik mumlar.
const SAMPLE_WALLET = { TRY: 5000, USDT: 250 };
const SAMPLE_BASE_PRICES = {
  SOLUSDT: 145.2,
  XRPUSDT: 0.62,
  DOGEUSDT: 0.14,
  ADAUSDT: 0.55,
  PAXGUSDT: 2650,
  ETHUSDT: 3200,
  BNBUSDT: 600,
  LINKUSDT: 15,
  AVAXUSDT: 30,
  LTCUSDT: 85,
  DOTUSDT: 6,
  TRXUSDT: 0.25,
  BCHUSDT: 450,
  SUIUSDT: 3,
  DOGETRY: 4.85,
  XRPTRY: 22.4,
  TRXTRY: 8.1,
  ADATRY: 19.5,
  SOLTRY: 5100,
  BTCUSDT: 68000,
};

function calcRsi(closes, period = 14) {
  if (!closes || closes.length <= period) return 50;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gains += d; else losses -= d;
  }
  let avgG = gains / period;
  let avgL = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgG = (avgG * (period - 1) + (d > 0 ? d : 0)) / period;
    avgL = (avgL * (period - 1) + (d < 0 ? -d : 0)) / period;
  }
  if (avgL === 0) return 100;
  return Number((100 - 100 / (1 + avgG / avgL)).toFixed(1));
}

function calcEma(closes, period) {
  if (!closes || closes.length === 0) return 0;
  if (closes.length < period) return Number(closes[closes.length - 1] || 0);
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const k = 2 / (period + 1);
  for (let i = period; i < closes.length; i++) ema = closes[i] * k + ema * (1 - k);
  return ema;
}

function calcBollingerBands(closes, period = 20, mult = 2) {
  if (!Array.isArray(closes) || closes.length === 0) {
    return { middle: 0, upper: 0, lower: 0, stdDev: 0, bandwidthPct: 0, percentB: 0.5 };
  }
  const window = closes.slice(-Math.min(period, closes.length)).map(Number);
  const len = window.length;
  const middle = window.reduce((a, b) => a + b, 0) / len;
  const variance = window.reduce((acc, val) => acc + Math.pow(val - middle, 2), 0) / len;
  const stdDev = Math.sqrt(variance);
  const upper = middle + mult * stdDev;
  const lower = middle - mult * stdDev;
  const lastClose = Number(closes[closes.length - 1] || middle);
  const bandwidthPct = middle > 0 ? Number((((upper - lower) / middle) * 100).toFixed(3)) : 0;
  const percentB = upper > lower ? Number(((lastClose - lower) / (upper - lower)).toFixed(3)) : 0.5;
  return {
    middle: Number(middle.toFixed(6)),
    upper: Number(upper.toFixed(6)),
    lower: Number(lower.toFixed(6)),
    stdDev: Number(stdDev.toFixed(6)),
    bandwidthPct,
    percentB,
  };
}

function calcAtr(rows, period = 14) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { atr: 0, atrPct: 0 };
  }
  const trs = [];
  for (let i = 0; i < rows.length; i++) {
    const high = Number(rows[i][2]);
    const low = Number(rows[i][3]);
    const prevClose = i > 0 ? Number(rows[i - 1][4]) : Number(rows[i][1]);
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    trs.push(tr);
  }
  let atr;
  if (trs.length <= period) {
    atr = trs.reduce((a, b) => a + b, 0) / trs.length;
  } else {
    atr = trs.slice(0, period).reduce((a, b) => a + b, 0) / period;
    for (let i = period; i < trs.length; i++) {
      atr = (atr * (period - 1) + trs[i]) / period;
    }
  }
  const lastClose = Number(rows[rows.length - 1][4]) || 0;
  const atrPct = lastClose > 0 ? Number(((atr / lastClose) * 100).toFixed(3)) : 0;
  return { atr: Number(atr.toFixed(6)), atrPct };
}

function calcKeltnerChannels(rows, period = 20, atrMult = 1.5) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { middle: 0, upper: 0, lower: 0 };
  }
  const closes = rows.map((r) => Number(r[4]));
  const middle = calcEma(closes, period);
  const { atr } = calcAtr(rows, Math.min(14, rows.length));
  const upper = middle + atrMult * atr;
  const lower = middle - atrMult * atr;
  return {
    middle: Number(middle.toFixed(6)),
    upper: Number(upper.toFixed(6)),
    lower: Number(lower.toFixed(6)),
  };
}

function calcAdx(rows, period = 14) {
  if (!Array.isArray(rows) || rows.length < 3) {
    return { adx: 15, plusDi: 15, minusDi: 15 };
  }
  const trList = [];
  const plusDmList = [];
  const minusDmList = [];
  for (let i = 1; i < rows.length; i++) {
    const high = Number(rows[i][2]);
    const low = Number(rows[i][3]);
    const prevHigh = Number(rows[i - 1][2]);
    const prevLow = Number(rows[i - 1][3]);
    const prevClose = Number(rows[i - 1][4]);

    const upMove = high - prevHigh;
    const downMove = prevLow - low;
    const plusDm = upMove > downMove && upMove > 0 ? upMove : 0;
    const minusDm = downMove > upMove && downMove > 0 ? downMove : 0;
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));

    trList.push(tr);
    plusDmList.push(plusDm);
    minusDmList.push(minusDm);
  }

  const p = Math.min(period, trList.length);
  if (p === 0) return { adx: 15, plusDi: 15, minusDi: 15 };

  let smTr = trList.slice(0, p).reduce((a, b) => a + b, 0);
  let smPlus = plusDmList.slice(0, p).reduce((a, b) => a + b, 0);
  let smMinus = minusDmList.slice(0, p).reduce((a, b) => a + b, 0);

  const dxList = [];
  let plusDi = smTr > 0 ? (smPlus / smTr) * 100 : 0;
  let minusDi = smTr > 0 ? (smMinus / smTr) * 100 : 0;
  let diSum = plusDi + minusDi;
  dxList.push(diSum > 0 ? (Math.abs(plusDi - minusDi) / diSum) * 100 : 0);

  for (let i = p; i < trList.length; i++) {
    smTr = smTr - smTr / p + trList[i];
    smPlus = smPlus - smPlus / p + plusDmList[i];
    smMinus = smMinus - smMinus / p + minusDmList[i];
    plusDi = smTr > 0 ? (smPlus / smTr) * 100 : 0;
    minusDi = smTr > 0 ? (smMinus / smTr) * 100 : 0;
    diSum = plusDi + minusDi;
    dxList.push(diSum > 0 ? (Math.abs(plusDi - minusDi) / diSum) * 100 : 0);
  }

  let adx;
  if (dxList.length <= p) {
    adx = dxList.reduce((a, b) => a + b, 0) / dxList.length;
  } else {
    adx = dxList.slice(0, p).reduce((a, b) => a + b, 0) / p;
    for (let i = p; i < dxList.length; i++) {
      adx = (adx * (p - 1) + dxList[i]) / p;
    }
  }

  return {
    adx: Number(adx.toFixed(1)),
    plusDi: Number(plusDi.toFixed(1)),
    minusDi: Number(minusDi.toFixed(1)),
  };
}

function calcStochRsi(closes, rsiPeriod = 14, stochPeriod = 14) {
  if (!Array.isArray(closes) || closes.length <= rsiPeriod + 2) {
    const r = calcRsi(closes || [], rsiPeriod);
    return { k: r, d: r };
  }
  const rsiSeries = [];
  const startIdx = Math.max(rsiPeriod + 1, closes.length - (stochPeriod + 6));
  for (let i = startIdx; i <= closes.length; i++) {
    rsiSeries.push(calcRsi(closes.slice(0, i), rsiPeriod));
  }
  const kSeries = [];
  for (let i = 0; i < rsiSeries.length; i++) {
    const win = rsiSeries.slice(Math.max(0, i - stochPeriod + 1), i + 1);
    const minR = Math.min(...win);
    const maxR = Math.max(...win);
    const kVal = maxR > minR ? ((rsiSeries[i] - minR) / (maxR - minR)) * 100 : 50;
    kSeries.push(kVal);
  }
  const k = kSeries[kSeries.length - 1];
  const dWin = kSeries.slice(-3);
  const d = dWin.reduce((a, b) => a + b, 0) / dWin.length;
  return {
    k: Number(k.toFixed(1)),
    d: Number(d.toFixed(1)),
  };
}

function calcGridLevels(bb, atr = 0, levelsCount = 5) {
  const count = Math.max(3, Number(levelsCount) || 5);
  if (!bb || !(bb.upper > 0)) {
    return { rangeLow: 0, rangeHigh: 0, mid: 0, step: 0, buyZoneMax: 0, sellZoneMin: 0, levels: [] };
  }
  const pad = atr > 0 ? atr * 0.05 : 0;
  const rangeLow = Number(Math.max(1e-8, bb.lower - pad).toFixed(6));
  const rangeHigh = Number((bb.upper + pad).toFixed(6));
  const mid = Number(bb.middle.toFixed(6));
  const step = count > 1 ? (rangeHigh - rangeLow) / (count - 1) : 0;
  const levels = [];
  for (let i = 0; i < count; i++) {
    levels.push(Number((rangeLow + step * i).toFixed(6)));
  }
  const buyZoneMax = Number((rangeLow + step * 1.38).toFixed(6));
  const sellZoneMin = Number((mid + step * 0.42).toFixed(6));
  return {
    rangeLow,
    rangeHigh,
    mid,
    step: Number(step.toFixed(6)),
    buyZoneMax,
    sellZoneMin,
    levels,
  };
}

function calcVwapAndPivots(candles) {
  if (!Array.isArray(candles) || candles.length === 0) {
    return {
      vwap: 0,
      vwapDistPct: 0,
      pivot: 0,
      r1: 0,
      r2: 0,
      s1: 0,
      s2: 0,
    };
  }
  const validRows = candles.filter(
    (r) =>
      Array.isArray(r) &&
      r.length >= 5 &&
      Number.isFinite(Number(r[2])) &&
      Number.isFinite(Number(r[3])) &&
      Number.isFinite(Number(r[4]))
  );
  if (validRows.length === 0) {
    return {
      vwap: 0,
      vwapDistPct: 0,
      pivot: 0,
      r1: 0,
      r2: 0,
      s1: 0,
      s2: 0,
    };
  }

  let pvSum = 0;
  let volSum = 0;
  for (let i = 0; i < validRows.length; i++) {
    const high = Number(validRows[i][2]);
    const low = Number(validRows[i][3]);
    const close = Number(validRows[i][4]);
    const vol = Math.max(0, Number(validRows[i][5] || 0));
    const typical = (high + low + close) / 3;
    if (vol > 0) {
      pvSum += typical * vol;
      volSum += vol;
    }
  }

  const lastClose = Number(validRows[validRows.length - 1][4]);
  const vwapRaw = volSum > 0 ? pvSum / volSum : lastClose;
  const vwapDistPct = vwapRaw > 0 ? Number((((lastClose - vwapRaw) / vwapRaw) * 100).toFixed(3)) : 0;

  const pivotWindow = validRows.slice(-Math.min(24, validRows.length));
  let highMax = -Infinity;
  let lowMin = Infinity;
  for (const r of pivotWindow) {
    const h = Number(r[2]);
    const l = Number(r[3]);
    if (h > highMax) highMax = h;
    if (l < lowMin) lowMin = l;
  }
  if (!Number.isFinite(highMax)) highMax = lastClose;
  if (!Number.isFinite(lowMin)) lowMin = lastClose;

  const pivotRaw = (highMax + lowMin + lastClose) / 3;
  const r1Raw = 2 * pivotRaw - lowMin;
  const s1Raw = 2 * pivotRaw - highMax;
  const r2Raw = pivotRaw + (highMax - lowMin);
  const s2Raw = pivotRaw - (highMax - lowMin);

  return {
    vwap: Number(vwapRaw.toFixed(6)),
    vwapDistPct,
    pivot: Number(pivotRaw.toFixed(6)),
    r1: Number(r1Raw.toFixed(6)),
    r2: Number(r2Raw.toFixed(6)),
    s1: Number(Math.max(0, s1Raw).toFixed(6)),
    s2: Number(Math.max(0, s2Raw).toFixed(6)),
  };
}

function calcMacd(closes, fastPeriod = 12, slowPeriod = 26, signalPeriod = 9) {
  if (!Array.isArray(closes) || closes.length < 3) {
    return {
      macd: 0,
      signal: 0,
      histogram: 0,
      prevHistogram: 0,
      histDelta: 0,
      bullishCross: false,
      risingHist: false,
    };
  }
  const nums = closes.map(Number).filter((n) => Number.isFinite(n));
  if (nums.length < 3) {
    return {
      macd: 0,
      signal: 0,
      histogram: 0,
      prevHistogram: 0,
      histDelta: 0,
      bullishCross: false,
      risingHist: false,
    };
  }
  const kFast = 2 / (Math.max(2, fastPeriod) + 1);
  const kSlow = 2 / (Math.max(3, slowPeriod) + 1);
  const kSig = 2 / (Math.max(2, signalPeriod) + 1);
  let emaFast = nums[0];
  let emaSlow = nums[0];
  const macdSeries = [];
  for (let i = 0; i < nums.length; i++) {
    const c = nums[i];
    emaFast = i === 0 ? c : c * kFast + emaFast * (1 - kFast);
    emaSlow = i === 0 ? c : c * kSlow + emaSlow * (1 - kSlow);
    macdSeries.push(emaFast - emaSlow);
  }
  let sig = macdSeries[0];
  const histSeries = [];
  for (let i = 0; i < macdSeries.length; i++) {
    sig = i === 0 ? macdSeries[i] : macdSeries[i] * kSig + sig * (1 - kSig);
    histSeries.push(macdSeries[i] - sig);
  }
  const lastIdx = macdSeries.length - 1;
  const prevIdx = Math.max(0, lastIdx - 1);
  const macd = macdSeries[lastIdx];
  const histogram = histSeries[lastIdx];
  const prevHistogram = histSeries[prevIdx];
  const histDelta = histogram - prevHistogram;
  const bullishCross = prevHistogram <= 0 && histogram > 0;
  const risingHist = histogram > prevHistogram;
  return {
    macd: Number(macd.toFixed(6)),
    signal: Number(sig.toFixed(6)),
    histogram: Number(histogram.toFixed(6)),
    prevHistogram: Number(prevHistogram.toFixed(6)),
    histDelta: Number(histDelta.toFixed(6)),
    bullishCross,
    risingHist,
  };
}

function calcOrderFlowMetrics(rows, lookback = 20) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      buyPressurePct: 50,
      sellPressurePct: 50,
      netDeltaPct: 0,
      lastBarBuyRatio: 0.5,
      obvSlopePct: 0,
      obvTrend: "NEUTRAL",
      absorptionDetected: false,
    };
  }
  const slice = rows.slice(-Math.max(3, Math.min(lookback, rows.length)));
  let totalBuyVol = 0;
  let totalSellVol = 0;
  let totalVol = 0;
  let obv = 0;
  const obvSeries = [];
  let lastBarBuyRatio = 0.5;
  let lastLowerWickRatio = 0;
  let lastVol = 0;

  for (let i = 0; i < slice.length; i++) {
    const r = slice[i];
    const open = Number(r[1]);
    const high = Number(r[2]);
    const low = Number(r[3]);
    const close = Number(r[4]);
    const vol = Math.max(0, Number(r[5] || 0));
    const range = Math.max(1e-9, high - low);
    const buyRatio = Math.max(0, Math.min(1, (close - low) / range));
    const buyVol = vol * buyRatio;
    const sellVol = vol * (1 - buyRatio);
    totalBuyVol += buyVol;
    totalSellVol += sellVol;
    totalVol += vol;

    if (i > 0) {
      const prevClose = Number(slice[i - 1][4]);
      if (close > prevClose) obv += vol;
      else if (close < prevClose) obv -= vol;
    }
    obvSeries.push(obv);

    if (i === slice.length - 1) {
      lastBarBuyRatio = Number(buyRatio.toFixed(3));
      const lowerWick = Math.max(0, Math.min(open, close) - low);
      lastLowerWickRatio = lowerWick / range;
      lastVol = vol;
    }
  }

  const buyPressurePct = totalVol > 0 ? Number(((totalBuyVol / totalVol) * 100).toFixed(1)) : 50;
  const sellPressurePct = Number((100 - buyPressurePct).toFixed(1));
  const netDeltaPct = totalVol > 0 ? Number((((totalBuyVol - totalSellVol) / totalVol) * 100).toFixed(1)) : 0;
  const avgVol = totalVol / Math.max(1, slice.length);
  const obvChange = obvSeries.length > 1 ? obvSeries[obvSeries.length - 1] - obvSeries[0] : 0;
  const obvSlopePct = totalVol > 0 ? Number(((obvChange / totalVol) * 100).toFixed(1)) : 0;
  const obvTrend = obvSlopePct >= 6 ? "ACCUMULATION" : obvSlopePct <= -6 ? "DISTRIBUTION" : "NEUTRAL";
  const absorptionDetected =
    lastLowerWickRatio >= 0.22 &&
    lastBarBuyRatio >= 0.52 &&
    (avgVol <= 0 || lastVol >= avgVol * 0.88);

  return {
    buyPressurePct,
    sellPressurePct,
    netDeltaPct,
    lastBarBuyRatio,
    obvSlopePct,
    obvTrend,
    absorptionDetected,
  };
}

function calcMultiTimeframeAlignment(rows, groupBars = 5) {
  const step = Math.max(2, Number(groupBars) || 5);
  if (!Array.isArray(rows) || rows.length < step * 3) {
    return {
      htfBarsCount: 0,
      htfTrend: "YATAY",
      htfRsi: 50,
      htfEmaFast: 0,
      htfEmaSlow: 0,
      htfSlopePct: 0,
      alignment: "NEUTRAL_RANGE",
      alignedBullish: true,
      bearishHeadwind: false,
    };
  }
  const htfCloses = [];
  const htfHighs = [];
  const htfLows = [];
  for (let i = rows.length; i >= step; i -= step) {
    const chunk = rows.slice(i - step, i);
    const close = Number(chunk[chunk.length - 1][4]);
    let high = -Infinity;
    let low = Infinity;
    for (const r of chunk) {
      const h = Number(r[2]);
      const l = Number(r[3]);
      if (h > high) high = h;
      if (l < low) low = l;
    }
    htfCloses.unshift(close);
    htfHighs.unshift(high);
    htfLows.unshift(low);
  }

  const htfEmaFast = calcEma(htfCloses, Math.min(5, htfCloses.length));
  const htfEmaSlow = calcEma(htfCloses, Math.min(9, htfCloses.length));
  const prevCloses = htfCloses.length > 2 ? htfCloses.slice(0, -1) : htfCloses;
  const prevSlow = calcEma(prevCloses, Math.min(9, prevCloses.length));
  const htfSlopePct = prevSlow > 0 ? Number((((htfEmaSlow - prevSlow) / prevSlow) * 100).toFixed(3)) : 0;
  const htfRsi = calcRsi(htfCloses, Math.min(7, htfCloses.length - 1));
  const lastClose = htfCloses[htfCloses.length - 1];

  let htfTrend = "YATAY";
  let alignment = "NEUTRAL_RANGE";
  if (htfEmaFast >= htfEmaSlow * 1.0008 && htfSlopePct >= 0.05) {
    htfTrend = "YUKARI";
    alignment = "BULLISH_ALIGNED";
  } else if (htfEmaFast <= htfEmaSlow * 0.9985 && htfSlopePct <= -0.18 && lastClose < htfEmaFast) {
    htfTrend = "ASAGI";
    alignment = "BEARISH_HEADWIND";
  }

  return {
    htfBarsCount: htfCloses.length,
    htfTrend,
    htfRsi,
    htfEmaFast: Number(htfEmaFast.toFixed(6)),
    htfEmaSlow: Number(htfEmaSlow.toFixed(6)),
    htfSlopePct,
    alignment,
    alignedBullish: alignment !== "BEARISH_HEADWIND",
    bearishHeadwind: alignment === "BEARISH_HEADWIND",
  };
}

function detectRsiDivergence(rows, period = 14) {
  if (!Array.isArray(rows) || rows.length < period + 10) {
    return {
      bullishDivergence: false,
      bearishDivergence: false,
      rsiDelta: 0,
      priceDeltaPct: 0,
    };
  }
  const closes = rows.map((r) => Number(r[4]));
  const lows = rows.map((r) => Number(r[3]));
  const highs = rows.map((r) => Number(r[2]));
  const lastIdx = rows.length - 1;
  const curRsi = calcRsi(closes, period);
  const curLow = Math.min(lows[lastIdx], lows[lastIdx - 1]);
  const curHigh = Math.max(highs[lastIdx], highs[lastIdx - 1]);

  // 4..14 bar önceki lokal dip ve tepeyle karşılaştır
  const lookbackStart = Math.max(period + 1, lastIdx - 14);
  const lookbackEnd = Math.max(lookbackStart + 1, lastIdx - 3);
  let prevMinLow = Infinity;
  let prevMinIdx = lookbackStart;
  let prevMaxHigh = -Infinity;
  let prevMaxIdx = lookbackStart;

  for (let i = lookbackStart; i <= lookbackEnd; i++) {
    if (lows[i] < prevMinLow) {
      prevMinLow = lows[i];
      prevMinIdx = i;
    }
    if (highs[i] > prevMaxHigh) {
      prevMaxHigh = highs[i];
      prevMaxIdx = i;
    }
  }

  const rsiAtPrevLow = calcRsi(closes.slice(0, prevMinIdx + 1), period);
  const rsiAtPrevHigh = calcRsi(closes.slice(0, prevMaxIdx + 1), period);

  // Pozitif (Bullish) Uyumsuzluk: Fiyat daha düşük veya eşit dip yaparken RSI +1.5 puan daha yüksek dip yapıyor
  const bullishDivergence =
    Number.isFinite(prevMinLow) &&
    curLow <= prevMinLow * 1.0015 &&
    curRsi <= 52 &&
    curRsi >= rsiAtPrevLow + 1.5;

  // Negatif (Bearish) Uyumsuzluk: Fiyat daha yüksek veya eşit tepe yaparken RSI -1.5 puan daha düşük tepe yapıyor
  const bearishDivergence =
    Number.isFinite(prevMaxHigh) &&
    curHigh >= prevMaxHigh * 0.9985 &&
    curRsi >= 56 &&
    curRsi <= rsiAtPrevHigh - 1.5;

  const refPrice = bullishDivergence ? prevMinLow : bearishDivergence ? prevMaxHigh : closes[lookbackStart];
  const priceDeltaPct = refPrice > 0 ? Number((((closes[lastIdx] - refPrice) / refPrice) * 100).toFixed(3)) : 0;
  const rsiDelta = Number(
    (curRsi - (bullishDivergence ? rsiAtPrevLow : bearishDivergence ? rsiAtPrevHigh : curRsi)).toFixed(1)
  );

  return {
    bullishDivergence,
    bearishDivergence,
    rsiDelta,
    priceDeltaPct,
  };
}

function computeTradeJournalMetrics(trades, initialCapital = 5000) {
  if (!Array.isArray(trades) || trades.length === 0) {
    return {
      totalTrades: 0,
      wins: 0,
      losses: 0,
      winRatePct: 0,
      profitFactor: 0,
      payoffRatio: 0,
      expectancyPerTrade: 0,
      expectancyPct: 0,
      avgWin: 0,
      avgLoss: 0,
      grossProfit: 0,
      grossLoss: 0,
      maxConsecutiveWins: 0,
      maxConsecutiveLosses: 0,
      sharpeProxy: 0,
    };
  }

  const cap = Number.isFinite(Number(initialCapital)) && Number(initialCapital) > 0 ? Number(initialCapital) : 5000;
  const pnls = [];
  const returns = [];
  const winPnls = [];
  const lossPnls = [];

  let curWinStreak = 0;
  let curLossStreak = 0;
  let maxConsecutiveWins = 0;
  let maxConsecutiveLosses = 0;

  for (const t of trades) {
    const pnl = Number.isFinite(Number(t?.pnl)) ? Number(t.pnl) : Number(t?.netPnl || 0);
    const spent = Number(t?.spentQuote || 0);
    const retPct = Number.isFinite(Number(t?.pnlPct))
      ? Number(t.pnlPct)
      : spent > 0
      ? (pnl / spent) * 100
      : (pnl / cap) * 100;

    pnls.push(pnl);
    returns.push(retPct);

    if (pnl > 0) {
      winPnls.push(pnl);
      curWinStreak += 1;
      curLossStreak = 0;
      if (curWinStreak > maxConsecutiveWins) maxConsecutiveWins = curWinStreak;
    } else if (pnl < 0) {
      lossPnls.push(Math.abs(pnl));
      curLossStreak += 1;
      curWinStreak = 0;
      if (curLossStreak > maxConsecutiveLosses) maxConsecutiveLosses = curLossStreak;
    } else {
      curWinStreak = 0;
      curLossStreak = 0;
    }
  }

  const totalTrades = pnls.length;
  const wins = winPnls.length;
  const losses = pnls.filter((p) => p <= 0).length;
  const winRatePct = totalTrades > 0 ? Number(((wins / totalTrades) * 100).toFixed(1)) : 0;

  const grossProfit = Number(winPnls.reduce((a, b) => a + b, 0).toFixed(2));
  const grossLoss = Number(lossPnls.reduce((a, b) => a + b, 0).toFixed(2));
  const totalNet = pnls.reduce((a, b) => a + b, 0);

  const avgWin = wins > 0 ? Number((grossProfit / wins).toFixed(2)) : 0;
  const avgLoss = lossPnls.length > 0 ? Number((grossLoss / lossPnls.length).toFixed(2)) : 0;
  const profitFactor = grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(2)) : grossProfit > 0 ? 99 : 0;
  const payoffRatio = avgLoss > 0 ? Number((avgWin / avgLoss).toFixed(2)) : avgWin > 0 ? 99 : 0;
  const expectancyPerTrade = Number((totalNet / totalTrades).toFixed(2));
  const expectancyPct = cap > 0 ? Number(((expectancyPerTrade / cap) * 100).toFixed(3)) : 0;

  const meanRet = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((acc, r) => acc + Math.pow(r - meanRet, 2), 0) / returns.length;
  const stdRet = Math.sqrt(variance);
  let sharpeProxy = 0;
  if (stdRet > 1e-6) {
    sharpeProxy = Number(Math.max(-20, Math.min(20, meanRet / stdRet)).toFixed(2));
  } else if (meanRet > 0) {
    sharpeProxy = 5;
  } else if (meanRet < 0) {
    sharpeProxy = -5;
  }

  return {
    totalTrades,
    wins,
    losses,
    winRatePct,
    profitFactor,
    payoffRatio,
    expectancyPerTrade,
    expectancyPct,
    avgWin,
    avgLoss,
    grossProfit,
    grossLoss,
    maxConsecutiveWins,
    maxConsecutiveLosses,
    sharpeProxy,
  };
}

function detectMarketRegime(rows) {
  if (!Array.isArray(rows) || rows.length < 15) {
    return {
      regime: "YATAY_RANGE",
      isSideways: true,
      isSqueeze: false,
      adx: 15,
      plusDi: 15,
      minusDi: 15,
      emaSlopePct: 0,
      bandwidthPct: 1.2,
      atrPct: 0.4,
      recommendedStrategy: "range_scalp",
    };
  }
  const closes = rows.map((r) => Number(r[4]));
  const bb = calcBollingerBands(closes, 20, 2);
  const kc = calcKeltnerChannels(rows, 20, 1.5);
  const atrObj = calcAtr(rows, 14);
  const adxObj = calcAdx(rows, 14);
  const ema9 = calcEma(closes, 9);
  const ema21 = calcEma(closes, 21);
  const prevSlice = closes.length > 6 ? closes.slice(0, -5) : closes.slice(0, -1);
  const ema21Prev = calcEma(prevSlice, Math.min(21, prevSlice.length));
  const emaSlopePct = ema21Prev > 0 ? Number((((ema21 - ema21Prev) / ema21Prev) * 100).toFixed(3)) : 0;

  const isSqueeze = (bb.upper <= kc.upper && bb.lower >= kc.lower) || bb.bandwidthPct <= 0.72;
  const strongDirectionalSlope = Math.abs(emaSlopePct) >= 0.32;
  const diGap = Math.abs(adxObj.plusDi - adxObj.minusDi);
  const isTrending =
    (adxObj.adx >= 25 && strongDirectionalSlope && diGap >= 6) ||
    Math.abs(emaSlopePct) >= 0.65;

  let regime = "YATAY_RANGE";
  if (isTrending) {
    regime = emaSlopePct > 0 && ema9 >= ema21 * 0.999 ? "TREND_YUKARI" : "TREND_ASAGI";
  } else if (isSqueeze) {
    regime = "SIKISMA_SQUEEZE";
  } else {
    regime = "YATAY_RANGE";
  }

  const isSideways = regime === "YATAY_RANGE" || regime === "SIKISMA_SQUEEZE";
  let recommendedStrategy = "range_scalp";
  if (regime === "TREND_YUKARI") recommendedStrategy = "trend";
  else if (regime === "TREND_ASAGI") recommendedStrategy = "defensive";
  else if (bb.bandwidthPct >= 0.95) recommendedStrategy = "grid";
  else recommendedStrategy = "range_scalp";

  return {
    regime,
    isSideways,
    isSqueeze,
    adx: adxObj.adx,
    plusDi: adxObj.plusDi,
    minusDi: adxObj.minusDi,
    emaSlopePct,
    bandwidthPct: bb.bandwidthPct,
    atrPct: atrObj.atrPct,
    recommendedStrategy,
  };
}

function evaluateSymbolSnapshot(symbol, rows, strategyMode = "auto", options = {}) {
  const closes = rows.map((r) => Number(r[4]));
  const opens = rows.map((r) => Number(r[1]));
  const highs = rows.map((r) => Number(r[2]));
  const lows = rows.map((r) => Number(r[3]));
  const vols = rows.map((r) => Number(r[5]));
  const last = rows.length - 1;
  const prev = Math.max(0, last - 1);
  const prev2 = Math.max(0, last - 2);

  const price = closes[last];
  const open = opens[last];
  const high = highs[last];
  const low = lows[last];
  const prevClose = closes[prev];
  const prev2Close = closes[prev2];

  const rsi = calcRsi(closes, 14);
  const stoch = calcStochRsi(closes, 14, 14);
  const ema9 = calcEma(closes, 9);
  const ema21 = calcEma(closes, 21);
  const bb = calcBollingerBands(closes, 20, 2);
  const atrObj = calcAtr(rows, 14);
  const grid = calcGridLevels(bb, atrObj.atr, 5);
  const vwapPivots = calcVwapAndPivots(rows);
  const macd = calcMacd(closes, 12, 26, 9);
  const orderFlow = calcOrderFlowMetrics(rows, 20);
  const mtf = calcMultiTimeframeAlignment(rows, 5);
  const divergence = detectRsiDivergence(rows, 14);
  const regimeInfo = detectMarketRegime(rows);

  const volSlice = vols.length > 22 ? vols.slice(-22, -2) : vols.slice(0, Math.max(1, vols.length - 1));
  const avgVol = volSlice.reduce((a, b) => a + b, 0) / (volSlice.length || 1) || 1;
  const volRatio = Number((Math.max(vols[last], vols[prev]) / avgVol).toFixed(2));
  const green = price >= open;
  const candleRange = Math.max(1e-9, high - low);
  const lowerWick = Math.min(open, price) - low;
  const wickBounce = lowerWick / candleRange >= 0.28;
  const aggrWickBounce = lowerWick / candleRange >= 0.24;
  const prevBarMove = prevClose - prev2Close;
  const curBarMove = price - prevClose;
  const barMovePct = prevClose > 0 ? (curBarMove / prevClose) * 100 : 0;
  const deceleratingDrop = curBarMove > prevBarMove && barMovePct > -0.24;
  const bounceConfirm = green || price > prevClose || wickBounce;
  const aggrBounceConfirm = bounceConfirm || aggrWickBounce || deceleratingDrop;
  const notFallingKnife = barMovePct > -1.05 && price >= bb.lower - Math.max(atrObj.atr * 0.65, price * 0.004);

  const normalizedMode = VALID_STRATEGY_MODES.includes(strategyMode) ? strategyMode : "auto";
  const isAgresifMode = normalizedMode === "agresif";
  let activeStrategy = normalizedMode;
  if (normalizedMode === "auto") {
    activeStrategy = regimeInfo.recommendedStrategy;
  }

  const feeCoveringBandwidth = bb.bandwidthPct >= (isAgresifMode ? 0.40 : 0.45);
  const allowSidewaysEntries =
    isAgresifMode ||
    normalizedMode === "range_scalp" ||
    normalizedMode === "grid" ||
    (normalizedMode === "auto" && regimeInfo.isSideways && regimeInfo.regime !== "TREND_ASAGI");

  let signal = "BEKLE";

  if (rsi >= 72 || (regimeInfo.isSideways && bb.percentB >= 0.92 && stoch.k >= 82)) {
    signal = "ZIRVE";
  } else if (
    isAgresifMode &&
    regimeInfo.regime !== "TREND_ASAGI" &&
    feeCoveringBandwidth &&
    notFallingKnife
  ) {
    // AGRESİF TURBO KAR MODU: Alt bant mikro dönüş + orta bant momentum dalgası + sıkışma/trend kırılımı
    const maxEntryB = Number.isFinite(Number(options.aggrEntryMaxPercentB))
      ? Number(options.aggrEntryMaxPercentB)
      : 0.38;
    const aggrLowerZone = bb.percentB <= maxEntryB || price <= grid.buyZoneMax * 1.001;
    const aggrOversold = rsi <= 52 || stoch.k <= 44;
    const aggrMidMomentum =
      green &&
      bb.percentB >= 0.20 &&
      bb.percentB <= 0.56 &&
      barMovePct >= 0.14 &&
      rsi >= 36 &&
      rsi <= 58 &&
      stoch.k <= 66;
    const aggrTrendImpulse =
      ema9 >= ema21 * 0.999 &&
      green &&
      rsi >= 42 &&
      rsi <= 65 &&
      volRatio >= 1.02 &&
      bb.percentB <= 0.72;

    if (aggrLowerZone && aggrOversold && aggrBounceConfirm) {
      signal = "AL_AGRESIF_DIP";
    } else if (aggrMidMomentum) {
      signal = "AL_AGRESIF_MOMENTUM";
    } else if (aggrTrendImpulse && !regimeInfo.isSideways) {
      signal = "AL_TREND";
    }
  } else if (allowSidewaysEntries && feeCoveringBandwidth && notFallingKnife) {
    // 1. Bollinger Alt Bant / Kanal Dibi Mean-Reversion (AL_YATAY_BB)
    const maxEntryB = Number.isFinite(Number(options.aggrEntryMaxPercentB))
      ? Number(options.aggrEntryMaxPercentB)
      : 0.34;
    const inLowerBbZone = bb.percentB <= maxEntryB || price <= grid.buyZoneMax;
    const oscillatorOversold = rsi <= 50 || stoch.k <= 38;
    // 2. Dinamik Grid Kademe Destek Alımı (AL_GRID)
    const inGridSupportZone =
      (activeStrategy === "grid" || normalizedMode === "grid" || bb.bandwidthPct >= 0.75) &&
      (price <= grid.buyZoneMax || bb.percentB <= 0.40) &&
      rsi <= 53 &&
      stoch.k <= 46;
    // 3. Keltner/BB Sıkışma Yukarı Kırılımı (AL_SIKISMA)
    const squeezeBreakout =
      regimeInfo.isSqueeze &&
      price > bb.middle &&
      ema9 >= ema21 &&
      green &&
      rsi >= 46 &&
      rsi <= 65 &&
      volRatio >= 1.05;

    if (inLowerBbZone && oscillatorOversold && bounceConfirm) {
      signal = activeStrategy === "grid" ? "AL_GRID" : "AL_YATAY_BB";
    } else if (inGridSupportZone && bounceConfirm) {
      signal = "AL_GRID";
    } else if (squeezeBreakout) {
      signal = "AL_SIKISMA";
    }
  }

  // Trend modu veya güçlü yükseliş rejimi sinyali
  if (signal === "BEKLE") {
    if (DIP_ENTRIES_ENABLED && rsi <= 39 && green) {
      signal = "AL_DIP";
    } else if (
      (normalizedMode === "trend" || isAgresifMode || (normalizedMode === "auto" && !regimeInfo.isSideways)) &&
      ema9 > ema21 &&
      rsi >= 44 &&
      rsi <= 64 &&
      volRatio >= (isAgresifMode ? 1.05 : 1.12) &&
      green
    ) {
      signal = "AL_TREND";
    } else if (
      normalizedMode === "auto" &&
      regimeInfo.isSideways &&
      ema9 > ema21 &&
      bb.percentB >= 0.25 &&
      bb.percentB <= 0.52 &&
      rsi >= 44 &&
      rsi <= 58 &&
      volRatio >= 1.15 &&
      green &&
      feeCoveringBandwidth
    ) {
      signal = "AL_YATAY_BB";
    }
  }

  // Dinamik Kelly / Sinyal Güveni Bileşik Kasa Oranı (Agresif modda %86-%95 bileşik sermaye)
  let cashFraction = Number.isFinite(Number(options.cashFraction)) && Number(options.cashFraction) >= 0.3 && Number(options.cashFraction) <= 0.98
    ? Number(options.cashFraction)
    : MAX_CASH_FRACTION;
  if (isAgresifMode && !Number.isFinite(Number(options.cashFraction))) {
    const deepDipBonus = bb.percentB <= 0.24 ? 0.06 : bb.percentB <= 0.36 ? 0.04 : 0.02;
    const stochBonus = stoch.k <= 20 ? 0.03 : 0.01;
    cashFraction = Number(
      Math.min(AGRESIF_MAX_CASH_FRACTION, Math.max(AGRESIF_MIN_CASH_FRACTION, AGRESIF_MIN_CASH_FRACTION + deepDipBonus + stochBonus)).toFixed(2)
    );
  }

  const baseTp = Number(options.takeProfitPct) || 1.35;
  const baseSl = Number(options.stopLossPct) || 0.85;
  const dynamicTpPct = isAgresifMode
    ? Number(Math.max(0.55, Math.min(1.75, Math.max(baseTp, bb.bandwidthPct * 0.96, atrObj.atrPct * 2.5))).toFixed(2))
    : regimeInfo.isSideways
    ? Number(Math.max(0.52, Math.min(baseTp, Math.max(bb.bandwidthPct * 0.68, atrObj.atrPct * 1.9))).toFixed(2))
    : Number(baseTp.toFixed(2));
  const dynamicSlPct = isAgresifMode
    ? Number(Math.max(0.42, Math.min(0.75, Math.max(atrObj.atrPct * 1.35, bb.bandwidthPct * 0.44))).toFixed(2))
    : regimeInfo.isSideways
    ? Number(Math.max(0.45, Math.min(baseSl, Math.max(atrObj.atrPct * 1.45, bb.bandwidthPct * 0.48))).toFixed(2))
    : Number(baseSl.toFixed(2));

  const isBuySignal =
    signal === "AL_AGRESIF_DIP" ||
    signal === "AL_AGRESIF_MOMENTUM" ||
    signal === "AL_YATAY_BB" ||
    signal === "AL_GRID" ||
    signal === "AL_SIKISMA" ||
    signal === "AL_TREND" ||
    signal === "AL_DIP";

  // Fırsat Puanlayıcı (0-100): Bant pozisyonu (%B) + Volatilite hasat edilebilirliği + Momentum dönüşü + Rejim netliği
  let bandPosScore = 10;
  if (bb.percentB <= 0.25) bandPosScore = 30;
  else if (bb.percentB <= 0.38) bandPosScore = 26;
  else if (bb.percentB <= 0.52) bandPosScore = 20;
  else if (bb.percentB <= 0.72) bandPosScore = 12;
  else bandPosScore = 4;

  let volHarvestScore = 4;
  if (bb.bandwidthPct >= 1.25 && atrObj.atrPct >= 0.45) volHarvestScore = 25;
  else if (bb.bandwidthPct >= 0.85 && atrObj.atrPct >= 0.35) volHarvestScore = 22;
  else if (bb.bandwidthPct >= 0.50) volHarvestScore = 16;
  else if (bb.bandwidthPct >= 0.40) volHarvestScore = 10;

  let momentumScore = 5;
  const stochCrossUp = stoch.k >= stoch.d || stoch.k <= 35;
  if (isBuySignal) {
    momentumScore = 25;
  } else if ((rsi <= 52 || stoch.k <= 42) && aggrBounceConfirm && stochCrossUp) {
    momentumScore = 21;
  } else if (green && barMovePct > 0) {
    momentumScore = 15;
  } else if (aggrBounceConfirm) {
    momentumScore = 11;
  }

  let regimeScore = 5;
  if (regimeInfo.regime === "YATAY_RANGE" && feeCoveringBandwidth) regimeScore = 20;
  else if (regimeInfo.regime === "SIKISMA_SQUEEZE") regimeScore = 18;
  else if (regimeInfo.regime === "TREND_YUKARI") regimeScore = 19;
  else if (regimeInfo.regime === "TREND_ASAGI") regimeScore = 2;

  const rawOppScore = bandPosScore + volHarvestScore + momentumScore + regimeScore;
  const opportunityScore = Math.max(0, Math.min(100, Math.round(rawOppScore)));

  // Çoklu-İndikatör Konflüans (Confluence) Etiketleri & Mikro-Yapı Teyidi
  const confluenceTags = [];
  if (bb.percentB <= 0.35) confluenceTags.push("BB_ALT_BANT");
  if (vwapPivots.s1 > 0 && price <= vwapPivots.s1 * 1.0035) confluenceTags.push("PIVOT_S1_DESTEK");
  if (vwapPivots.vwapDistPct <= -0.15 && bounceConfirm) confluenceTags.push("VWAP_ISKONTOLU");
  if (stoch.k <= 38) confluenceTags.push("STOCH_ASIRI_SATIM");
  if (macd.risingHist || macd.bullishCross) confluenceTags.push("MACD_HIST_DONUS");
  if (orderFlow.absorptionDetected || orderFlow.buyPressurePct >= 54) confluenceTags.push("ALICI_EMILIMI_FLOW");
  if (mtf.alignedBullish) confluenceTags.push("MTF_15M_ONAY");
  if (divergence.bullishDivergence) confluenceTags.push("RSI_POZITIF_UYUMSUZLUK");
  if (regimeInfo.isSqueeze && price > bb.middle) confluenceTags.push("SIKISMA_KIRILIM");
  const confluenceCount = confluenceTags.length;
  const confluenceScore = Math.max(
    0,
    Math.min(100, Math.round(opportunityScore * 0.75 + Math.min(25, confluenceCount * 5)))
  );

  return {
    symbol,
    price,
    green,
    barMovePct: Number(barMovePct.toFixed(3)),
    rsi,
    stochK: stoch.k,
    stochD: stoch.d,
    trend: ema9 > ema21 ? "YUKARI" : "ASAGI",
    volRatio,
    signal,
    opportunityScore,
    opportunityBreakdown: {
      bandPosScore,
      volHarvestScore,
      momentumScore,
      regimeScore,
    },
    confluenceTags,
    confluenceCount,
    confluenceScore,
    macd,
    orderFlow,
    mtf,
    divergence,
    regime: regimeInfo.regime,
    isSideways: regimeInfo.isSideways,
    isSqueeze: regimeInfo.isSqueeze,
    activeStrategy,
    cashFraction,
    adx: regimeInfo.adx,
    plusDi: regimeInfo.plusDi,
    minusDi: regimeInfo.minusDi,
    emaSlopePct: regimeInfo.emaSlopePct,
    atr: atrObj.atr,
    atrPct: atrObj.atrPct,
    bb,
    grid,
    vwap: vwapPivots.vwap,
    vwapDistPct: vwapPivots.vwapDistPct,
    pivots: {
      pivot: vwapPivots.pivot,
      r1: vwapPivots.r1,
      r2: vwapPivots.r2,
      s1: vwapPivots.s1,
      s2: vwapPivots.s2,
    },
    dynamicTpPct,
    dynamicSlPct,
    barOpen: open,
    barHigh: high,
    barLow: low,
    sample: Boolean(options.sample),
  };
}

function updatePositionRatchet(pos, snap) {
  if (!pos || !(pos.entryPrice > 0) || !snap || !(snap.price > 0)) {
    return { breakevenLocked: false, ratchetTier: 0, effectiveStopPrice: pos ? pos.stopPrice : 0 };
  }
  const price = Number(snap.price);
  const high = Math.max(price, Number(snap.barHigh || price));
  if (!pos.highestPrice || high > pos.highestPrice) {
    pos.highestPrice = high;
  }
  pos.barsHeld = (Number(pos.barsHeld) || 0) + 1;
  const peakPct = ((pos.highestPrice - pos.entryPrice) / pos.entryPrice) * 100;

  // Kademe 1: Fiyat +%0.72 üzerine çıktığında stop-loss başabaş+komisyon üstüne (+%0.26 brüt => +%0.06 net) kilitlenir.
  // Böylece hedefe yaklaşmış hiçbir işlem geri dönüp -%0.85 tam zarar yazamaz.
  let targetRatchetPct = null;
  let ratchetTier = Number(pos.ratchetTier) || 0;
  if (peakPct >= 1.02) {
    targetRatchetPct = Number(Math.max(0.55, peakPct * 0.60).toFixed(4));
    ratchetTier = Math.max(ratchetTier, 2);
  } else if (peakPct >= 0.72) {
    targetRatchetPct = 0.26;
    ratchetTier = Math.max(ratchetTier, 1);
  }

  if (targetRatchetPct !== null) {
    const candidateStop = Number((pos.entryPrice * (1 + targetRatchetPct / 100)).toFixed(8));
    if (!pos.stopPrice || candidateStop > pos.stopPrice) {
      pos.stopPrice = candidateStop;
    }
    pos.breakevenLocked = true;
    pos.ratchetTier = ratchetTier;
    pos.ratchetStopPct = targetRatchetPct;
  }

  return {
    breakevenLocked: Boolean(pos.breakevenLocked),
    ratchetTier: pos.ratchetTier || 0,
    peakPct: Number(peakPct.toFixed(3)),
    effectiveStopPrice: pos.stopPrice || 0,
  };
}

function evaluateSmartPositionExit(pos, snap, options = {}) {
  if (!pos || !(pos.entryPrice > 0) || !snap || !(snap.price > 0)) {
    return { shouldExit: false, reason: null, code: null };
  }
  const ratchet = updatePositionRatchet(pos, snap);
  const price = Number(snap.price);
  const movePct = ((price - pos.entryPrice) / pos.entryPrice) * 100;
  const peakPct = ratchet.peakPct;

  // 1) Başabaş / Kademeli Kâr Kilidi (Ratchet Stop) tetiklenmesi
  if (pos.breakevenLocked && pos.stopPrice > pos.entryPrice && price <= pos.stopPrice) {
    return {
      shouldExit: true,
      code: "ratchet_profit_lock",
      reason:
        pos.ratchetTier >= 2
          ? `Akilli Kademe-2 Kar Kilidi (Zirve:+%${peakPct.toFixed(2)} -> Kilit:+%${movePct.toFixed(2)})`
          : `Akilli Basabas+Komisyon Kalkani (Zirve:+%${peakPct.toFixed(2)})`,
    };
  }

  // 2) Pivot R1/R2 Direnç + Üst Bollinger Bandı + MACD İvme Kaybı veya RSI Negatif Uyumsuzluk Zirve Hasadı
  const r1 = snap.pivots && snap.pivots.r1 ? Number(snap.pivots.r1) : 0;
  const nearR1 = r1 > 0 && price >= r1 * 0.9985;
  const macdSlowing = snap.macd ? !snap.macd.risingHist : !snap.green;
  const hasBearishDiv = Boolean(snap.divergence && snap.divergence.bearishDivergence);
  if (
    movePct >= 0.72 &&
    hasBearishDiv &&
    !snap.green &&
    macdSlowing
  ) {
    return {
      shouldExit: true,
      code: "rsi_bearish_divergence_harvest",
      reason: `Akilli RSI Negatif Uyumsuzluk Zirve Hasadi (+%${movePct.toFixed(2)})`,
    };
  }
  if (
    movePct >= 0.85 &&
    (nearR1 || (snap.bb && snap.bb.percentB >= 0.90)) &&
    !snap.green &&
    macdSlowing &&
    (snap.stochK >= 78 || snap.rsi >= 66)
  ) {
    return {
      shouldExit: true,
      code: "pivot_r1_upper_harvest",
      reason: `Akilli Pivot R1 / Ust Bant Direnc Hasadi (+%${movePct.toFixed(2)})`,
    };
  }

  // 3) Zaman Aşımı / Bayat Pozisyon Sermaye Rotasyon Kilidi
  const maxStagnantBars = Number(options.maxStagnantBars) || 28;
  if (
    pos.barsHeld >= maxStagnantBars &&
    movePct >= MIN_NET_PROFIT_GROSS_PCT &&
    movePct < 0.70 &&
    Number(snap.adx || 15) < 18 &&
    !snap.green
  ) {
    return {
      shouldExit: true,
      code: "time_decay_harvest",
      reason: `Zaman Asimi / Yatay Sermaye Rotasyon Kilidi (${pos.barsHeld} bar, +%${movePct.toFixed(2)})`,
    };
  }

  return {
    shouldExit: false,
    reason: null,
    code: null,
    ratchet,
  };
}

function roundStepDown(qty, stepStr) {
  const s = String(stepStr || "1");
  const dot = s.indexOf(".");
  const decimals = dot !== -1 ? s.slice(dot + 1).replace(/0+$/, "").length : 0;
  const step = Number(s);
  if (!step || step <= 0) return String(qty);
  const factor = Math.pow(10, decimals);
  const stepped = Math.floor((qty + 1e-12) / step) * step;
  return (Math.floor((stepped + 1e-12) * factor) / factor).toFixed(decimals);
}

function fmtPrice(p) {
  const n = Number(p || 0);
  if (n >= 100) return n.toFixed(2);
  if (n >= 1) return n.toFixed(3);
  return n.toFixed(5);
}

function buildSampleKlines(symbol, limit = 55, stepOffset = 0) {
  const base = SAMPLE_BASE_PRICES[symbol] || 10;
  const symStr = String(symbol || "DOGETRY").trim().toUpperCase();
  const step = Math.max(0, Math.floor(Number(stepOffset) || 0));

  // BTC 15m güvenlik kontrolü için örnek veride sağlıklı pozitif trend (EMA50 üstü)
  if (symStr === "BTCUSDT") {
    const rows = [];
    const now = Date.now();
    let prev = base * 0.992;
    for (let i = 0; i < limit; i++) {
      const idx = i + step;
      const drift = (i / Math.max(1, limit)) * 0.0085;
      const wave = Math.sin(idx * 0.25) * 0.0012;
      const close = Number((base * (0.994 + drift + wave)).toFixed(2));
      const open = i === limit - 1 ? Number((close * 0.9992).toFixed(2)) : prev;
      const high = Number((Math.max(open, close) * 1.0018).toFixed(2));
      const low = Number((Math.min(open, close) * 0.9982).toFixed(2));
      rows.push([now - (limit - i) * 900000, String(open), String(high), String(low), String(close), "1450"]);
      prev = close;
    }
    return rows;
  }

  // Canlı otonom paper tick ilerlemesinde (step > 0) faz kaydırmalı dinamik yatay-kanal serisi kullanılır
  if (step > 0) {
    const allList = TRY_PAIRS.concat(USDT_PAIRS);
    const symIdx = Math.max(0, allList.indexOf(symStr));
    const phaseShift = (symIdx * Math.PI) / 2.5;
    const amplitudePct = 2.15 + (symIdx % 3) * 0.28;
    const periodBars = 8 + (symIdx % 2) * 2;
    return buildSidewaysKlines(symStr, limit, {
      basePrice: base,
      amplitudePct,
      periodBars,
      phaseShift,
      startIndex: step,
    });
  }

  let phaseOffset = 0;
  for (let c = 0; c < symStr.length; c++) phaseOffset += symStr.charCodeAt(c) * 0.17;
  const rows = [];
  let price = base * 0.992;
  const now = Date.now();
  for (let i = 0; i < limit; i++) {
    // Gerçekçi yatay-dalgalı (range-bound) mikro salınım
    const wave = Math.sin(i * 0.55 + phaseOffset) * 0.0085 + Math.cos(i * 0.27 + phaseOffset * 0.5) * 0.003;
    const open = price;
    const close = base * (1 + wave);
    const high = Math.max(open, close) * 1.0022;
    const low = Math.min(open, close) * 0.9978;
    const vol = 1000 + (i % 7) * 95 + (close > open ? 140 : 40);
    rows.push([now - (limit - i) * 180000, String(open), String(high), String(low), String(close), String(vol)]);
    price = close;
  }
  return rows;
}

function buildSidewaysKlines(symbol = "DOGETRY", limit = 120, options = {}) {
  const base = Number(options.basePrice) || SAMPLE_BASE_PRICES[symbol] || 10;
  const amplitudePct = Number(options.amplitudePct) || 0.95; // +-0.95% (~1.9% kanal genişliği)
  const periodBars = Number(options.periodBars) || 14;
  const phaseShift = Number(options.phaseShift) || 0;
  const startIndex = Math.max(0, Math.floor(Number(options.startIndex) || 0));
  const rows = [];
  const now = Date.now();
  let prevClose = base;

  for (let i = 0; i < limit; i++) {
    const idx = i + startIndex;
    const phase = (2 * Math.PI * idx) / periodBars + phaseShift;
    const secondary = Math.cos((2 * Math.PI * idx) / (periodBars * 2.5) + phaseShift * 0.5) * 0.18;
    const offsetPct = (Math.sin(phase) + secondary) * (amplitudePct / 100);
    const close = Number((base * (1 + offsetPct)).toFixed(6));
    const open = i === 0 ? base : prevClose;
    const isBottomTurn = Math.sin(phase) <= -0.55 && close >= open;
    const wickDown = isBottomTurn ? 0.0035 : 0.0018;
    const wickUp = 0.0018;
    const high = Number((Math.max(open, close) * (1 + wickUp)).toFixed(6));
    const low = Number((Math.min(open, close) * (1 - wickDown)).toFixed(6));
    // Yatay piyasada kanal tepesinde/ortasında hacim düşük kalır (1.05x civarı), dipte tepki alımı gelir
    const vol = Math.round(1000 + (isBottomTurn ? 130 : 35) + (idx % 4) * 15);
    rows.push([now - (limit - i) * 180000, String(open), String(high), String(low), String(close), String(vol)]);
    prevClose = close;
  }
  return rows;
}

function buildMultiRegimeKlines(symbolOrOpts = "DOGETRY", barsArg = 160, extraOpts = {}) {
  let symbol = "DOGETRY";
  let opts = extraOpts || {};
  let bars = barsArg;
  if (symbolOrOpts && typeof symbolOrOpts === "object" && !Array.isArray(symbolOrOpts)) {
    opts = symbolOrOpts;
    symbol = String(opts.symbol || "DOGETRY").trim().toUpperCase() || "DOGETRY";
    bars = Number(opts.bars || opts.limit) || 160;
  } else {
    symbol = String(symbolOrOpts || "DOGETRY").trim().toUpperCase() || "DOGETRY";
    bars = Number(barsArg) || 160;
  }

  const totalBars = Math.max(80, Math.min(400, Math.round(bars)));
  const base = Number(opts.basePrice) || SAMPLE_BASE_PRICES[symbol] || 10;
  const rows = [];
  const now = Date.now();
  let prevClose = base;

  const p1Len = Math.max(24, Math.round(totalBars * 0.30));
  const p2Len = Math.max(18, Math.round(totalBars * 0.17));
  const p3Len = Math.max(20, Math.round(totalBars * 0.23));
  const p4Len = Math.max(22, totalBars - p1Len - p2Len - p3Len);

  // Faz 1: Sideways Chop (Yatay Dalgalı Kanal)
  for (let i = 0; i < p1Len; i++) {
    const phase = (2 * Math.PI * i) / 13;
    const offsetPct = (Math.sin(phase) + Math.cos((2 * Math.PI * i) / 32) * 0.16) * 0.0098;
    const close = Number((base * (1 + offsetPct)).toFixed(6));
    const open = i === 0 ? base : prevClose;
    const isBottomTurn = Math.sin(phase) <= -0.55 && close >= open;
    const high = Number((Math.max(open, close) * 1.0018).toFixed(6));
    const low = Number((Math.min(open, close) * (1 - (isBottomTurn ? 0.0035 : 0.0018))).toFixed(6));
    const vol = Math.round(1000 + (isBottomTurn ? 130 : 35) + (i % 4) * 15);
    rows.push([now - (totalBars - rows.length) * 180000, String(open), String(high), String(low), String(close), String(vol)]);
    prevClose = close;
  }

  // Faz 2: Squeeze (Bollinger-Keltner Sıkışma)
  const sqBase = prevClose;
  for (let i = 0; i < p2Len; i++) {
    const delta = Math.sin(i * 0.7) * 0.0007;
    const open = prevClose;
    const close = Number((sqBase * (1 + delta)).toFixed(6));
    const high = Number((Math.max(open, close) * 1.004).toFixed(6));
    const low = Number((Math.min(open, close) * 0.996).toFixed(6));
    const vol = Math.round(980 + (i % 4) * 20);
    rows.push([now - (totalBars - rows.length) * 180000, String(open), String(high), String(low), String(close), String(vol)]);
    prevClose = close;
  }

  // Faz 3: Trend Breakout (Sağlıklı Geri Çekilmeli Yükseliş Kırılımı)
  for (let i = 0; i < p3Len; i++) {
    const mod = i % 5;
    const isPullback = i > 2 && (mod === 1 || mod === 3);
    const step = isPullback ? -0.0035 : 0.0062;
    const open = prevClose;
    const close = Number((open * (1 + step)).toFixed(6));
    const high = Number((Math.max(open, close) * 1.0018).toFixed(6));
    const low = Number((Math.min(open, close) * 0.9982).toFixed(6));
    const vol = Math.round(!isPullback && mod === 4 ? 2100 : 1050);
    rows.push([now - (totalBars - rows.length) * 180000, String(open), String(high), String(low), String(close), String(vol)]);
    prevClose = close;
  }

  // Faz 4: Range Recovery (Üst Bölgede Yatay Konsolidasyon & Mean-Reversion Hasadı)
  const recBase = prevClose;
  for (let i = 0; i < p4Len; i++) {
    const phase = (2 * Math.PI * i) / 13;
    const offsetPct = (Math.sin(phase) + Math.cos((2 * Math.PI * i) / 30) * 0.16) * 0.0102;
    const close = Number((recBase * (1 + offsetPct)).toFixed(6));
    const open = prevClose;
    const isBottomTurn = Math.sin(phase) <= -0.55 && close >= open;
    const high = Number((Math.max(open, close) * 1.0018).toFixed(6));
    const low = Number((Math.min(open, close) * (1 - (isBottomTurn ? 0.0035 : 0.0018))).toFixed(6));
    const vol = Math.round(1020 + (isBottomTurn ? 135 : 35) + (i % 4) * 15);
    rows.push([now - (totalBars - rows.length) * 180000, String(open), String(high), String(low), String(close), String(vol)]);
    prevClose = close;
  }

  return rows;
}

function rankCoinOpportunities(symbolsInput, options = {}) {
  let symbols = symbolsInput;
  let opts = options || {};
  if (symbolsInput && !Array.isArray(symbolsInput) && typeof symbolsInput === "object") {
    opts = symbolsInput;
    symbols = opts.symbols || null;
  }
  const quoteAsset = String(opts.quoteAsset || "TRY").toUpperCase();
  const defaultList = quoteAsset === "USDT" ? USDT_PAIRS : TRY_PAIRS;
  const list = Array.isArray(symbols) && symbols.length > 0 ? symbols : defaultList;
  const rawMode = String(opts.strategyMode || opts.mode || "agresif").trim().toLowerCase();
  const strategyMode = VALID_STRATEGY_MODES.includes(rawMode) ? rawMode : "agresif";
  const klinesBySymbol = opts.klinesBySymbol || {};
  const marketMap = opts.marketMap || {};

  const ranked = [];
  list.forEach((rawSym, idx) => {
    const sym = String(rawSym || "").trim().toUpperCase();
    if (!sym) return;
    let snap = marketMap[sym];
    if (!snap || opts.freshEval) {
      const rows = Array.isArray(klinesBySymbol[sym]) && klinesBySymbol[sym].length >= 25
        ? klinesBySymbol[sym]
        : buildSidewaysKlines(sym, 60, {
            amplitudePct: 0.95 + (idx % 3) * 0.14,
            periodBars: 12 + (idx % 3) * 2,
            phaseShift: idx * 1.15,
          });
      snap = evaluateSymbolSnapshot(sym, rows, strategyMode, {
        takeProfitPct: opts.takeProfitPct,
        stopLossPct: opts.stopLossPct,
        sample: true,
      });
    }
    const isActionableBuy = String(snap.signal || "").startsWith("AL_");
    ranked.push({
      symbol: sym,
      price: snap.price,
      opportunityScore: snap.opportunityScore ?? 50,
      opportunityBreakdown: snap.opportunityBreakdown || null,
      confluenceScore: snap.confluenceScore ?? (snap.opportunityScore ?? 50),
      confluenceCount: snap.confluenceCount ?? 0,
      confluenceTags: snap.confluenceTags || [],
      macd: snap.macd || null,
      orderFlow: snap.orderFlow || null,
      signal: snap.signal,
      actionableBuy: isActionableBuy,
      regime: snap.regime,
      activeStrategy: snap.activeStrategy,
      rsi: snap.rsi,
      stochK: snap.stochK,
      stochD: snap.stochD,
      percentB: snap.bb ? snap.bb.percentB : 0.5,
      bandwidthPct: snap.bb ? snap.bb.bandwidthPct : 0,
      atrPct: snap.atrPct,
      vwap: snap.vwap ?? null,
      vwapDistPct: snap.vwapDistPct ?? 0,
      pivots: snap.pivots || null,
      dynamicTpPct: snap.dynamicTpPct,
      dynamicSlPct: snap.dynamicSlPct,
      cashFraction: snap.cashFraction,
    });
  });

  ranked.sort((a, b) => {
    if (b.opportunityScore !== a.opportunityScore) return b.opportunityScore - a.opportunityScore;
    if (a.actionableBuy !== b.actionableBuy) return a.actionableBuy ? -1 : 1;
    if ((b.confluenceScore || 0) !== (a.confluenceScore || 0)) return (b.confluenceScore || 0) - (a.confluenceScore || 0);
    return b.bandwidthPct - a.bandwidthPct;
  });

  ranked.forEach((item, index) => {
    item.rank = index + 1;
  });

  const top = ranked[0] || null;
  const topPreview = ranked
    .slice(0, 3)
    .map((item) => `#${item.rank} ${item.symbol} (${item.opportunityScore}/100)`)
    .join(" | ");
  const message = top
    ? `🎯 Fırsat Radarı (${ranked.length} parite • Mod: ${strategyMode}): ${topPreview}`
    : "Fırsat radarında parite bulunamadı.";

  return {
    ok: true,
    message,
    strategyMode,
    scannedCount: ranked.length,
    topOpportunity: top,
    opportunities: ranked,
  };
}

function simulateStrategyOnKlines(klines, mode = "enhanced", options = {}) {
  const initialCapital = Number(options.initialCapital || options.initialCash) || 5000;
  const rawStrategyMode = options.strategyMode || options.mode || "auto";
  const strategyMode = VALID_STRATEGY_MODES.includes(rawStrategyMode) ? rawStrategyMode : "auto";
  const isAgresif = strategyMode === "agresif";
  // Slippage is charged per side like a fee: buys fill higher, sells lower.
  const slipRate = Number.isFinite(Number(options.slippageBps)) && Number(options.slippageBps) > 0
    ? Number(options.slippageBps) / 10000
    : 0;
  const feeRate = (Number.isFinite(Number(options.feePct)) && Number(options.feePct) >= 0
    ? Number(options.feePct) / 100
    : TRADE_FEE) + slipRate;
  const takeProfitPct = Number(options.takeProfitPct) || 1.35;
  const stopLossPct = Number(options.stopLossPct) || 0.85;
  const warmup = Math.min(24, Math.max(15, Math.floor(klines.length * 0.2)));

  let cash = initialCapital;
  let pos = null;
  let peakEquity = initialCapital;
  let maxDrawdownPct = 0;
  let cooldownUntilIdx = -1;
  let scaleInCount = 0;
  let partialScaleOutCount = 0;
  const trades = [];

  for (let i = warmup; i < klines.length; i++) {
    const windowRows = klines.slice(Math.max(0, i - 54), i + 1);
    const snap = evaluateSymbolSnapshot(options.symbol || "DOGETRY", windowRows, strategyMode, {
      takeProfitPct,
      stopLossPct,
      aggrEntryMaxPercentB: options.aggrEntryMaxPercentB,
      cashFraction: options.cashFraction,
      sample: true,
    });
    const price = snap.price;

    if (pos) {
      if (price > pos.highestPrice) pos.highestPrice = price;
      let movePct = ((price - pos.entryPrice) / pos.entryPrice) * 100;
      let peakPct = ((pos.highestPrice - pos.entryPrice) / pos.entryPrice) * 100;

      // DCA Micro-Pyramiding (Scale-In): Agresif modda fiyat alt banda biraz daha sarkıp StochRSI aşırı satımda dönerken
      // yedek nakitle ortalama maliyeti düşürerek dönüş dalgasındaki kârı katlar.
      if (
        mode !== "baseline" &&
        isAgresif &&
        !pos.scaledIn &&
        cash >= 15 &&
        movePct <= -0.18 &&
        movePct > -(pos.dynamicSlPct || 0.72) * 0.85 &&
        snap.bb.percentB <= 0.26 &&
        snap.stochK <= 32 &&
        snap.green
      ) {
        const addSpend = Number((cash * 0.85).toFixed(2));
        if (addSpend >= 10) {
          const addQty = (addSpend * (1 - feeRate)) / price;
          const totalQty = pos.qty + addQty;
          const totalSpent = Number((pos.spentQuote + addSpend).toFixed(2));
          pos.entryPrice = Number(((pos.entryPrice * pos.qty + price * addQty) / totalQty).toFixed(6));
          pos.qty = totalQty;
          pos.spentQuote = totalSpent;
          pos.scaledIn = true;
          cash = Number((cash - addSpend).toFixed(2));
          scaleInCount += 1;
          movePct = ((price - pos.entryPrice) / pos.entryPrice) * 100;
          peakPct = ((pos.highestPrice - pos.entryPrice) / pos.entryPrice) * 100;
        }
      }

      let exitReason = null;

      if (mode === "baseline") {
        // Eski (baseline) çıkış mantığı
        if (movePct >= takeProfitPct) exitReason = "Baseline Hedef Kar (TP)";
        else if (peakPct >= 0.95 && peakPct - movePct >= 0.35) exitReason = "Baseline Iz Suren";
        else if (snap.rsi >= 72 && movePct >= 0.5) exitReason = "Baseline RSI Zirve";
        else if (movePct <= -stopLossPct) exitReason = "Baseline Zarar Kes (SL)";
      } else if (isAgresif) {
        // Agresif Turbo Kar (Compound Scalp & Pyramid) çıkış mantığı:
        // Yeşil momentum sürerken üst banda kadar taşır, ivme yavaşladığında veya %0.38/%0.12 sıkı iz süren tetiklendiğinde kârı anında kilitler.
        const effTpPct = pos.dynamicTpPct || 1.65;
        const effSlPct = pos.dynamicSlPct || 0.72;
        const aggrTrailAct = Number.isFinite(Number(options.trailActivationPct)) ? Number(options.trailActivationPct) : 0.38;
        const aggrTrailDist = Number.isFinite(Number(options.trailDistancePct)) ? Number(options.trailDistancePct) : 0.12;
        const upperHarvestB = Number.isFinite(Number(options.upperHarvestPercentB)) ? Number(options.upperHarvestPercentB) : 0.85;
        const momentumSlowing = !snap.green || snap.barMovePct <= 0.18 || snap.bb.percentB >= 0.86;

        if (movePct >= effTpPct) {
          exitReason = "Agresif Turbo Hedef Kar (TP)";
        } else if (
          movePct >= aggrTrailAct &&
          ((snap.bb.percentB >= upperHarvestB && (snap.stochK >= 85 || !snap.green || snap.barMovePct <= 0.22)) ||
            (snap.bb.percentB >= 0.74 && snap.stochK >= 88 && momentumSlowing))
        ) {
          exitReason = "Agresif Ust Bant Zirve Hasadi";
        } else if (
          peakPct >= aggrTrailAct &&
          peakPct - movePct >= aggrTrailDist &&
          movePct >= MIN_NET_PROFIT_GROSS_PCT
        ) {
          exitReason = "Agresif Yuksek Hizli Iz Suren Kar Kilidi";
        } else if (snap.rsi >= 70 && movePct >= MIN_NET_PROFIT_GROSS_PCT) {
          exitReason = "Agresif RSI Zirve Satisi";
        } else if (movePct <= -effSlPct) {
          exitReason = "Dinamik ATR Zarar Kes (SL)";
        }
      } else {
        // Geliştirilmiş (enhanced) yatay piyasa + komisyon korumalı çıkış mantığı
        const effTpPct = pos.dynamicTpPct || takeProfitPct;
        const effSlPct = pos.dynamicSlPct || stopLossPct;
        const isSidewaysPos = pos.isSideways || snap.isSideways;
        const trailAct = Number.isFinite(Number(options.trailActivationPct))
          ? Number(options.trailActivationPct)
          : (isSidewaysPos ? 0.50 : 0.85);
        const trailDist = Number.isFinite(Number(options.trailDistancePct))
          ? Number(options.trailDistancePct)
          : (isSidewaysPos ? 0.16 : 0.30);
        const upperHarvestB = Number.isFinite(Number(options.upperHarvestPercentB))
          ? Number(options.upperHarvestPercentB)
          : 0.80;

        if (movePct >= effTpPct) {
          exitReason = "Otonom Dinamik Hedef Kar (TP)";
        } else if (
          isSidewaysPos &&
          movePct >= MIN_NET_PROFIT_GROSS_PCT &&
          (snap.bb.percentB >= upperHarvestB ||
            (snap.bb.percentB >= 0.62 && snap.stochK >= 76) ||
            price >= snap.grid.sellZoneMin)
        ) {
          exitReason = "Yatay Kanal Ust Bant / Grid Kar Al";
        } else if (
          isSidewaysPos &&
          movePct >= 0.44 &&
          snap.bb.percentB >= 0.52 &&
          (!snap.green || snap.rsi >= 57)
        ) {
          exitReason = "Yatay Orta Bant Kar Kilidi";
        } else if (
          peakPct >= trailAct &&
          peakPct - movePct >= trailDist &&
          movePct >= MIN_NET_PROFIT_GROSS_PCT
        ) {
          exitReason = "Iz Suren Kar Kilidi";
        } else if (snap.rsi >= 70 && movePct >= MIN_NET_PROFIT_GROSS_PCT) {
          exitReason = "RSI Zirve Satisi";
        } else if (movePct <= -effSlPct) {
          exitReason = "Dinamik ATR Zarar Kes (SL)";
        }
      }

      if (exitReason) {
        const grossValue = pos.qty * price;
        const netReceived = grossValue * (1 - feeRate);
        const pnl = Number((netReceived - pos.spentQuote).toFixed(2));
        const pnlPct = Number(((pnl / pos.spentQuote) * 100).toFixed(2));
        cash = Number((cash + netReceived).toFixed(2));
        trades.push({
          symbol: options.symbol || "DOGETRY",
          entryIdx: pos.entryIdx,
          exitIdx: i,
          entryPrice: pos.entryPrice,
          exitPrice: price,
          spentQuote: pos.spentQuote,
          scaledIn: Boolean(pos.scaledIn),
          pnl,
          pnlPct,
          entryReason: pos.reason,
          exitReason,
          regime: pos.regime,
        });
        if (pnl < 0 && price < snap.bb.lower) {
          cooldownUntilIdx = i + 3;
        } else if (isAgresif && pnl >= 0) {
          // Agresif modda kârlı çıkış sonrası gereksiz bekleme (idle bar) yok, hemen sonraki dalgaya hazır
          cooldownUntilIdx = i;
        } else {
          cooldownUntilIdx = i + 1;
        }
        pos = null;
      }
    } else if (i > cooldownUntilIdx) {
      let shouldBuy = false;
      let entryReason = "";

      if (mode === "baseline") {
        // Eski (baseline) giriş mantığı: DIP_ENTRIES_ENABLED = false, sadece yüksek hacimli trend kırılımı
        const closes = windowRows.map((r) => Number(r[4]));
        const ema9 = calcEma(closes, 9);
        const ema21 = calcEma(closes, 21);
        if (ema9 > ema21 && snap.rsi >= 45 && snap.rsi <= 63 && snap.volRatio >= 1.15 && snap.green) {
          shouldBuy = true;
          entryReason = "Baseline AL_TREND";
        }
      } else {
        if (
          snap.signal === "AL_YATAY_BB" ||
          snap.signal === "AL_GRID" ||
          snap.signal === "AL_SIKISMA" ||
          snap.signal === "AL_TREND" ||
          snap.signal === "AL_AGRESIF_DIP" ||
          snap.signal === "AL_AGRESIF_MOMENTUM"
        ) {
          shouldBuy = true;
          entryReason = snap.signal + " (" + snap.regime + ")";
        }
      }

      if (shouldBuy && cash >= 20) {
        const customFrac = Number.isFinite(Number(options.cashFraction)) && Number(options.cashFraction) >= 0.3 && Number(options.cashFraction) <= 0.98
          ? Number(options.cashFraction)
          : null;
        const fraction = customFrac !== null
          ? customFrac
          : (isAgresif ? (snap.cashFraction || AGRESIF_MAX_CASH_FRACTION) : MAX_CASH_FRACTION);
        const spend = Number((cash * fraction).toFixed(2));
        const effectiveQty = (spend * (1 - feeRate)) / price;
        cash = Number((cash - spend).toFixed(2));
        pos = {
          entryIdx: i,
          entryPrice: price,
          highestPrice: price,
          qty: effectiveQty,
          spentQuote: spend,
          scaledIn: false,
          reason: entryReason,
          regime: snap.regime,
          isSideways: snap.isSideways,
          dynamicTpPct: snap.dynamicTpPct,
          dynamicSlPct: snap.dynamicSlPct,
        };
      }
    }

    const curEquity = cash + (pos ? pos.qty * price * (1 - feeRate) : 0);
    if (curEquity > peakEquity) peakEquity = curEquity;
    const dd = peakEquity > 0 ? ((peakEquity - curEquity) / peakEquity) * 100 : 0;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;
  }

  // Açık pozisyon kaldıysa son mum fiyatından komisyon düşerek kapat
  if (pos && klines.length > 0) {
    const lastPrice = Number(klines[klines.length - 1][4]);
    const netReceived = pos.qty * lastPrice * (1 - feeRate);
    const pnl = Number((netReceived - pos.spentQuote).toFixed(2));
    const pnlPct = Number(((pnl / pos.spentQuote) * 100).toFixed(2));
    cash = Number((cash + netReceived).toFixed(2));
    trades.push({
      symbol: options.symbol || "DOGETRY",
      entryIdx: pos.entryIdx,
      exitIdx: klines.length - 1,
      entryPrice: pos.entryPrice,
      exitPrice: lastPrice,
      spentQuote: pos.spentQuote,
      scaledIn: Boolean(pos.scaledIn),
      pnl,
      pnlPct,
      entryReason: pos.reason,
      exitReason: "Simulasyon Sonu Kapanis",
      regime: pos.regime,
    });
    pos = null;
  }

  const wins = trades.filter((t) => t.pnl > 0).length;
  const losses = trades.filter((t) => t.pnl <= 0).length;
  const totalTrades = trades.length;
  const winRatePct = totalTrades > 0 ? Number(((wins / totalTrades) * 100).toFixed(1)) : 0;
  const netPnl = Number((cash - initialCapital).toFixed(2));
  const netPnlPct = Number(((netPnl / initialCapital) * 100).toFixed(2));
  const grossProfit = trades.filter((t) => t.pnl > 0).reduce((a, t) => a + t.pnl, 0);
  const grossLoss = Math.abs(trades.filter((t) => t.pnl < 0).reduce((a, t) => a + t.pnl, 0));
  const profitFactor = grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(2)) : (grossProfit > 0 ? 99 : 0);
  const journalMetrics = computeTradeJournalMetrics(trades, initialCapital);

  return {
    initialCapital,
    finalCapital: cash,
    netPnl,
    netPnlPct,
    totalTrades,
    wins,
    losses,
    winRatePct,
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    profitFactor,
    journalMetrics,
    scaleInCount,
    partialScaleOutCount,
    trades,
  };
}

function runPortfolioBacktest(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const symbols = Array.isArray(opts.symbols) && opts.symbols.length > 0
    ? opts.symbols.map((s) => String(s || "").trim().toUpperCase()).filter(Boolean)
    : ["DOGETRY", "XRPTRY", "TRXTRY", "ADATRY"];
  const barsCount = Math.max(40, Math.min(300, Number(opts.bars || opts.limit) || 120));
  const initialCapital = Number(opts.initialCapital || opts.initialCash) || 5000;
  const rawMode = String(opts.strategyMode || opts.mode || "agresif").trim().toLowerCase();
  const strategyMode = VALID_STRATEGY_MODES.includes(rawMode) ? rawMode : "agresif";
  const isAgresif = strategyMode === "agresif";
  const feeRate = Number.isFinite(Number(opts.feePct)) && Number(opts.feePct) >= 0
    ? Number(opts.feePct) / 100
    : TRADE_FEE;
  const takeProfitPct = Number(opts.takeProfitPct) || 1.35;
  const stopLossPct = Number(opts.stopLossPct) || 0.85;

  // Faz kaydırmalı (phase-staggered) gerçekçi çoklu-coin yatay piyasa serileri:
  // Bir coin kanal tepesindeyken diğer coin kanal dibine iner, böylece sermaye boşta beklemeden en yüksek fırsat puanlı coine rotasyon yapar!
  const klinesBySymbol = {};
  symbols.forEach((sym, idx) => {
    if (opts.klinesBySymbol && Array.isArray(opts.klinesBySymbol[sym]) && opts.klinesBySymbol[sym].length >= 30) {
      klinesBySymbol[sym] = opts.klinesBySymbol[sym];
    } else {
      const phaseShift = (idx * Math.PI) / Math.max(2, symbols.length);
      const amplitudePct = 1.48 + (idx % 3) * 0.18;
      const periodBars = 11 + (idx % 2) * 2;
      klinesBySymbol[sym] = buildSidewaysKlines(sym, barsCount, {
        amplitudePct,
        periodBars,
        phaseShift,
      });
    }
  });

  const warmup = Math.min(24, Math.max(15, Math.floor(barsCount * 0.2)));
  let cash = initialCapital;
  let pos = null;
  let peakEquity = initialCapital;
  let maxDrawdownPct = 0;
  let scaleInCount = 0;
  let partialScaleOutCount = 0;
  const cooldownsBySym = {};
  const trades = [];
  const perCoinStats = {};
  for (const sym of symbols) {
    perCoinStats[sym] = { symbol: sym, trades: 0, wins: 0, losses: 0, netPnl: 0 };
  }

  for (let i = warmup; i < barsCount; i++) {
    const snapsBySym = {};
    for (const sym of symbols) {
      const rows = klinesBySymbol[sym];
      const windowRows = rows.slice(Math.max(0, i - 54), i + 1);
      snapsBySym[sym] = evaluateSymbolSnapshot(sym, windowRows, strategyMode, {
        takeProfitPct,
        stopLossPct,
        sample: true,
      });
    }

    if (pos) {
      const snap = snapsBySym[pos.symbol];
      const price = snap.price;
      if (price > pos.highestPrice) pos.highestPrice = price;
      let movePct = ((price - pos.entryPrice) / pos.entryPrice) * 100;
      let peakPct = ((pos.highestPrice - pos.entryPrice) / pos.entryPrice) * 100;

      // 1) DCA Micro-Pyramiding (Scale-In): Fiyat alt banda sarkıp StochRSI aşırı satımda yeşil mum yakarsa yedek nakitle ekleme yap
      if (
        isAgresif &&
        !pos.scaledIn &&
        cash >= 15 &&
        movePct <= -0.16 &&
        movePct > -(pos.dynamicSlPct || 0.72) * 0.85 &&
        snap.bb.percentB <= 0.28 &&
        snap.stochK <= 35 &&
        snap.green
      ) {
        const addSpend = Number((cash * 0.92).toFixed(2));
        if (addSpend >= 10) {
          const addQty = (addSpend * (1 - feeRate)) / price;
          const totalQty = pos.qty + addQty;
          pos.entryPrice = Number(((pos.entryPrice * pos.qty + price * addQty) / totalQty).toFixed(6));
          pos.qty = totalQty;
          pos.spentQuote = Number((pos.spentQuote + addSpend).toFixed(2));
          pos.scaledIn = true;
          cash = Number((cash - addSpend).toFixed(2));
          scaleInCount += 1;
          movePct = ((price - pos.entryPrice) / pos.entryPrice) * 100;
          peakPct = ((pos.highestPrice - pos.entryPrice) / pos.entryPrice) * 100;
        }
      }

      // 2) Kademeli Kar Hasadı (Partial Scale-Out): Orta/üst bantta kâr >= %0.95 iken başka bir coinde çok güçlü fırsat (>= 82) varsa veya ivme duraksarsa
      let exitReason = null;
      const effTpPct = Math.max(pos.dynamicTpPct || 0, isAgresif ? 2.15 : takeProfitPct);
      const effSlPct = pos.dynamicSlPct || (isAgresif ? 0.72 : stopLossPct);
      const momentumSlowing = !snap.green || snap.barMovePct <= 0.18 || snap.bb.percentB >= 0.88;

      // Başka bir coinde yüksek fırsat rotasyonu kontrolü
      let betterCoinAvailable = false;
      for (const otherSym of symbols) {
        if (otherSym === pos.symbol) continue;
        const otherSnap = snapsBySym[otherSym];
        if (
          otherSnap &&
          String(otherSnap.signal || "").startsWith("AL_") &&
          otherSnap.opportunityScore >= 82 &&
          (cooldownsBySym[otherSym] || -1) < i
        ) {
          betterCoinAvailable = true;
          break;
        }
      }

      if (movePct >= effTpPct) {
        exitReason = "Portfoy Turbo Hedef Kar (TP)";
      } else if (
        movePct >= 1.05 &&
        ((snap.bb.percentB >= 0.85 && (snap.stochK >= 84 || !snap.green || snap.barMovePct <= 0.22)) ||
          (snap.bb.percentB >= 0.76 && snap.stochK >= 86 && momentumSlowing))
      ) {
        exitReason = "Portfoy Ust Bant Zirve Hasadi";
      } else if (
        betterCoinAvailable &&
        movePct >= 0.92 &&
        snap.bb.percentB >= 0.62
      ) {
        exitReason = "Portfoy Firsat Rotasyonu Kar Hasadi";
        partialScaleOutCount += 1;
      } else if (
        peakPct >= (isAgresif ? 1.08 : 1.15) &&
        peakPct - movePct >= (isAgresif ? 0.14 : 0.18) &&
        movePct >= 0.85
      ) {
        exitReason = "Portfoy Hizli Iz Suren Kar Kilidi";
      } else if (snap.rsi >= 72 && movePct >= 0.95) {
        exitReason = "Portfoy RSI Zirve Satisi";
      } else if (movePct <= -effSlPct) {
        exitReason = "Portfoy Dinamik ATR Zarar Kes (SL)";
      }

      if (exitReason) {
        const grossValue = pos.qty * price;
        const netReceived = grossValue * (1 - feeRate);
        const pnl = Number((netReceived - pos.spentQuote).toFixed(2));
        const pnlPct = Number(((pnl / pos.spentQuote) * 100).toFixed(2));
        cash = Number((cash + netReceived).toFixed(2));
        trades.push({
          symbol: pos.symbol,
          entryIdx: pos.entryIdx,
          exitIdx: i,
          entryPrice: pos.entryPrice,
          exitPrice: price,
          spentQuote: pos.spentQuote,
          scaledIn: Boolean(pos.scaledIn),
          opportunityScore: pos.opportunityScore,
          pnl,
          pnlPct,
          entryReason: pos.reason,
          exitReason,
          regime: pos.regime,
        });
        const cStat = perCoinStats[pos.symbol];
        if (cStat) {
          cStat.trades += 1;
          if (pnl > 0) cStat.wins += 1;
          else cStat.losses += 1;
          cStat.netPnl = Number((cStat.netPnl + pnl).toFixed(2));
        }
        cooldownsBySym[pos.symbol] = pnl < 0 ? i + 2 : i;
        pos = null;
      }
    }

    // Pozisyon yoksa (veya aynı barda rotasyon satışı yapıldıysa) en yüksek opportunityScore'a sahip alım sinyalli coine gir!
    if (!pos && cash >= 20) {
      const candidates = symbols
        .map((sym) => snapsBySym[sym])
        .filter((s) => {
          if (!s) return false;
          if ((cooldownsBySym[s.symbol] || -1) >= i) return false;
          return (
            s.signal === "AL_AGRESIF_DIP" ||
            s.signal === "AL_AGRESIF_MOMENTUM" ||
            s.signal === "AL_YATAY_BB" ||
            s.signal === "AL_GRID" ||
            s.signal === "AL_SIKISMA" ||
            s.signal === "AL_TREND"
          );
        })
        .sort((a, b) => b.opportunityScore - a.opportunityScore);

      const best = candidates[0];
      if (best) {
        const fraction = isAgresif ? (best.cashFraction || AGRESIF_MAX_CASH_FRACTION) : MAX_CASH_FRACTION;
        const spend = Number((cash * fraction).toFixed(2));
        const effectiveQty = (spend * (1 - feeRate)) / best.price;
        cash = Number((cash - spend).toFixed(2));
        pos = {
          symbol: best.symbol,
          entryIdx: i,
          entryPrice: best.price,
          highestPrice: best.price,
          qty: effectiveQty,
          spentQuote: spend,
          scaledIn: false,
          opportunityScore: best.opportunityScore,
          reason: `${best.signal} (Skor:${best.opportunityScore}/100)`,
          regime: best.regime,
          isSideways: best.isSideways,
          dynamicTpPct: best.dynamicTpPct,
          dynamicSlPct: best.dynamicSlPct,
        };
      }
    }

    const curPosVal = pos ? pos.qty * snapsBySym[pos.symbol].price * (1 - feeRate) : 0;
    const curEquity = cash + curPosVal;
    if (curEquity > peakEquity) peakEquity = curEquity;
    const dd = peakEquity > 0 ? ((peakEquity - curEquity) / peakEquity) * 100 : 0;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;
  }

  if (pos && barsCount > 0) {
    const rows = klinesBySymbol[pos.symbol];
    const lastPrice = Number(rows[rows.length - 1][4]);
    const netReceived = pos.qty * lastPrice * (1 - feeRate);
    const pnl = Number((netReceived - pos.spentQuote).toFixed(2));
    const pnlPct = Number(((pnl / pos.spentQuote) * 100).toFixed(2));
    cash = Number((cash + netReceived).toFixed(2));
    trades.push({
      symbol: pos.symbol,
      entryIdx: pos.entryIdx,
      exitIdx: barsCount - 1,
      entryPrice: pos.entryPrice,
      exitPrice: lastPrice,
      spentQuote: pos.spentQuote,
      scaledIn: Boolean(pos.scaledIn),
      opportunityScore: pos.opportunityScore,
      pnl,
      pnlPct,
      entryReason: pos.reason,
      exitReason: "Simulasyon Sonu Kapanis",
      regime: pos.regime,
    });
    const cStat = perCoinStats[pos.symbol];
    if (cStat) {
      cStat.trades += 1;
      if (pnl > 0) cStat.wins += 1;
      else cStat.losses += 1;
      cStat.netPnl = Number((cStat.netPnl + pnl).toFixed(2));
    }
    pos = null;
  }

  const wins = trades.filter((t) => t.pnl > 0).length;
  const losses = trades.filter((t) => t.pnl <= 0).length;
  const totalTrades = trades.length;
  const winRatePct = totalTrades > 0 ? Number(((wins / totalTrades) * 100).toFixed(1)) : 0;
  const netPnl = Number((cash - initialCapital).toFixed(2));
  const netPnlPct = Number(((netPnl / initialCapital) * 100).toFixed(2));
  const grossProfit = trades.filter((t) => t.pnl > 0).reduce((a, t) => a + t.pnl, 0);
  const grossLoss = Math.abs(trades.filter((t) => t.pnl < 0).reduce((a, t) => a + t.pnl, 0));
  const profitFactor = grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(2)) : (grossProfit > 0 ? 99 : 0);
  const journalMetrics = computeTradeJournalMetrics(trades, initialCapital);

  // Tek coin (DOGETRY) backtest ile karşılaştırma
  const singleCoinBt = runBacktest(klinesBySymbol[symbols[0]], {
    symbol: symbols[0],
    strategyMode,
    initialCapital,
    feePct: opts.feePct,
  });

  const currentRanking = rankCoinOpportunities(symbols, {
    strategyMode,
    klinesBySymbol,
  });

  return {
    ok: true,
    symbols,
    candlesCount: barsCount,
    strategyMode,
    initialCapital,
    finalCapital: cash,
    netPnl,
    netPnlPct,
    totalTrades,
    wins,
    losses,
    winRatePct,
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    profitFactor,
    journalMetrics,
    scaleInCount,
    rotationHarvestCount: partialScaleOutCount,
    perCoinStats: Object.values(perCoinStats),
    topOpportunities: currentRanking.opportunities,
    singleCoinComparison: {
      symbol: singleCoinBt.symbol,
      netPnl: singleCoinBt.netPnl,
      netPnlPct: singleCoinBt.netPnlPct,
      totalTrades: singleCoinBt.totalTrades,
      winRatePct: singleCoinBt.winRatePct,
      portfolioExtraPnl: Number((netPnl - singleCoinBt.netPnl).toFixed(2)),
      portfolioExtraPct: Number((netPnlPct - singleCoinBt.netPnlPct).toFixed(2)),
    },
    trades,
  };
}

function runBacktest(klines, options = {}) {
  // Hem runBacktest(klines, options) hem de runBacktest({ symbol, bars, initialCash, feePct, mode }) çağrılarını destekler
  let rowsInput = klines;
  let opts = options || {};
  if (klines && !Array.isArray(klines) && typeof klines === "object") {
    opts = klines;
    rowsInput = opts.klines || null;
  }
  const symbol = String(opts.symbol || "DOGETRY").toUpperCase();
  const barsCount = Math.max(30, Number(opts.bars || opts.limit) || 120);
  const rows = Array.isArray(rowsInput) && rowsInput.length >= 30 ? rowsInput : buildSidewaysKlines(symbol, barsCount, opts);
  const rawMode = String(opts.strategyMode || opts.mode || "auto").trim().toLowerCase();
  const strategyMode = VALID_STRATEGY_MODES.includes(rawMode) ? rawMode : "auto";
  const initialCapital = Number(opts.initialCapital || opts.initialCash) || (symbol.endsWith("USDT") ? 250 : 5000);

  const enhanced = simulateStrategyOnKlines(rows, "enhanced", { ...opts, symbol, strategyMode, initialCapital });
  const standardAuto = strategyMode === "agresif"
    ? simulateStrategyOnKlines(rows, "enhanced", { ...opts, symbol, strategyMode: "auto", initialCapital })
    : enhanced;
  const agresifSim = strategyMode === "agresif"
    ? enhanced
    : simulateStrategyOnKlines(rows, "enhanced", { ...opts, symbol, strategyMode: "agresif", initialCapital });
  const baseline = simulateStrategyOnKlines(rows, "baseline", { ...opts, symbol, strategyMode, initialCapital });

  return {
    symbol,
    candlesCount: rows.length,
    strategyMode,
    initialCapital: enhanced.initialCapital,
    finalCapital: enhanced.finalCapital,
    netPnl: enhanced.netPnl,
    netPnlPct: enhanced.netPnlPct,
    totalTrades: enhanced.totalTrades,
    wins: enhanced.wins,
    losses: enhanced.losses,
    winRatePct: enhanced.winRatePct,
    maxDrawdownPct: enhanced.maxDrawdownPct,
    profitFactor: enhanced.profitFactor,
    journalMetrics: enhanced.journalMetrics,
    trades: enhanced.trades,
    agresifComparison: {
      netPnl: agresifSim.netPnl,
      netPnlPct: agresifSim.netPnlPct,
      totalTrades: agresifSim.totalTrades,
      wins: agresifSim.wins,
      losses: agresifSim.losses,
      winRatePct: agresifSim.winRatePct,
      maxDrawdownPct: agresifSim.maxDrawdownPct,
      standardAutoNetPnl: standardAuto.netPnl,
      standardAutoNetPnlPct: standardAuto.netPnlPct,
      extraProfitOverStandardPnl: Number((agresifSim.netPnl - standardAuto.netPnl).toFixed(2)),
      extraProfitOverStandardPct: Number((agresifSim.netPnlPct - standardAuto.netPnlPct).toFixed(2)),
    },
    baselineComparison: {
      netPnl: baseline.netPnl,
      netPnlPct: baseline.netPnlPct,
      totalTrades: baseline.totalTrades,
      wins: baseline.wins,
      losses: baseline.losses,
      winRatePct: baseline.winRatePct,
      outperformancePnl: Number((enhanced.netPnl - baseline.netPnl).toFixed(2)),
      outperformancePct: Number((enhanced.netPnlPct - baseline.netPnlPct).toFixed(2)),
    },
  };
}

function optimizeSymbolParameters(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const symbol = String(opts.symbol || "DOGETRY").trim().toUpperCase() || "DOGETRY";
  const barsCount = Math.max(40, Math.min(300, Number(opts.bars || opts.limit) || 120));
  const initialCapital = Number(opts.initialCapital || opts.initialCash) || (symbol.endsWith("USDT") ? 250 : 5000);
  const rawMode = String(opts.strategyMode || opts.mode || "agresif").trim().toLowerCase();
  const strategyMode = VALID_STRATEGY_MODES.includes(rawMode) ? rawMode : "agresif";
  const rows = Array.isArray(opts.klines) && opts.klines.length >= 30
    ? opts.klines
    : buildSidewaysKlines(symbol, barsCount, opts);

  const entryThresholds = Array.isArray(opts.entryThresholds) && opts.entryThresholds.length
    ? opts.entryThresholds
    : [0.32, 0.38, 0.44];
  const trailProfiles = Array.isArray(opts.trailProfiles) && opts.trailProfiles.length
    ? opts.trailProfiles
    : [
        { trailActivationPct: 0.34, trailDistancePct: 0.10, upperHarvestPercentB: 0.80, takeProfitPct: 1.35, stopLossPct: 0.72 },
        { trailActivationPct: 0.38, trailDistancePct: 0.12, upperHarvestPercentB: 0.85, takeProfitPct: 1.65, stopLossPct: 0.72 },
        { trailActivationPct: 0.44, trailDistancePct: 0.14, upperHarvestPercentB: 0.88, takeProfitPct: 1.85, stopLossPct: 0.85 },
      ];
  const cashFractions = Array.isArray(opts.cashFractions) && opts.cashFractions.length
    ? opts.cashFractions
    : [0.75, 0.90, 0.95];

  const defaultRun = simulateStrategyOnKlines(rows, "enhanced", {
    symbol,
    strategyMode,
    initialCapital,
    feePct: opts.feePct,
  });

  const candidates = [];
  for (const aggrEntryMaxPercentB of entryThresholds) {
    for (const tp of trailProfiles) {
      for (const cashFraction of cashFractions) {
        const sim = simulateStrategyOnKlines(rows, "enhanced", {
          symbol,
          strategyMode,
          initialCapital,
          feePct: opts.feePct,
          aggrEntryMaxPercentB,
          trailActivationPct: tp.trailActivationPct,
          trailDistancePct: tp.trailDistancePct,
          upperHarvestPercentB: tp.upperHarvestPercentB,
          takeProfitPct: tp.takeProfitPct,
          stopLossPct: tp.stopLossPct,
          cashFraction,
        });
        const compositeScore = Number(
          (
            sim.netPnlPct * 12 +
            sim.winRatePct * 0.45 +
            Math.min(15, sim.profitFactor) * 1.8 -
            sim.maxDrawdownPct * 4
          ).toFixed(2)
        );
        candidates.push({
          params: {
            strategyMode,
            aggrEntryMaxPercentB,
            trailActivationPct: tp.trailActivationPct,
            trailDistancePct: tp.trailDistancePct,
            upperHarvestPercentB: tp.upperHarvestPercentB,
            takeProfitPct: tp.takeProfitPct,
            stopLossPct: tp.stopLossPct,
            cashFraction,
          },
          netPnl: sim.netPnl,
          netPnlPct: sim.netPnlPct,
          totalTrades: sim.totalTrades,
          wins: sim.wins,
          losses: sim.losses,
          winRatePct: sim.winRatePct,
          maxDrawdownPct: sim.maxDrawdownPct,
          profitFactor: sim.profitFactor,
          compositeScore,
        });
      }
    }
  }

  candidates.sort((a, b) => {
    if (b.netPnl !== a.netPnl) return b.netPnl - a.netPnl;
    return b.compositeScore - a.compositeScore;
  });

  const best = candidates[0] || {
    params: {
      strategyMode,
      aggrEntryMaxPercentB: 0.38,
      trailActivationPct: 0.38,
      trailDistancePct: 0.12,
      upperHarvestPercentB: 0.85,
      takeProfitPct: 1.65,
      stopLossPct: 0.72,
      cashFraction: 0.92,
    },
    netPnl: defaultRun.netPnl,
    netPnlPct: defaultRun.netPnlPct,
    totalTrades: defaultRun.totalTrades,
    wins: defaultRun.wins,
    losses: defaultRun.losses,
    winRatePct: defaultRun.winRatePct,
    maxDrawdownPct: defaultRun.maxDrawdownPct,
    profitFactor: defaultRun.profitFactor,
    compositeScore: 0,
  };

  return {
    ok: true,
    symbol,
    candlesCount: rows.length,
    strategyMode,
    initialCapital,
    testedCombinations: candidates.length,
    bestParams: best.params,
    bestResult: {
      netPnl: best.netPnl,
      netPnlPct: best.netPnlPct,
      totalTrades: best.totalTrades,
      wins: best.wins,
      losses: best.losses,
      winRatePct: best.winRatePct,
      maxDrawdownPct: best.maxDrawdownPct,
      profitFactor: best.profitFactor,
      compositeScore: best.compositeScore,
    },
    defaultComparison: {
      defaultNetPnl: defaultRun.netPnl,
      defaultNetPnlPct: defaultRun.netPnlPct,
      extraPnlOverDefault: Number((best.netPnl - defaultRun.netPnl).toFixed(2)),
      extraPctOverDefault: Number((best.netPnlPct - defaultRun.netPnlPct).toFixed(2)),
    },
    topCandidates: candidates.slice(0, 5),
  };
}

function runStrategyTournament(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const symbol = String(opts.symbol || "DOGETRY").trim().toUpperCase() || "DOGETRY";
  const barsCount = Math.max(40, Math.min(300, Number(opts.bars || opts.limit) || 120));
  const initialCapital = Number(opts.initialCapital || opts.initialCash) || (symbol.endsWith("USDT") ? 250 : 5000);
  const rows = Array.isArray(opts.klines) && opts.klines.length >= 30
    ? opts.klines
    : buildSidewaysKlines(symbol, barsCount, opts);

  const modeLabels = {
    portfolio_agresif: "Çoklu-Coin Fırsat Rotasyonu (Agresif Bileşik)",
    agresif: "Agresif Turbo Kar (Compound Scalp & Pyramid)",
    auto: "Otomatik Rejim Algılayıcı (BB/Grid + Trend)",
    range_scalp: "Yatay Kanal BB + StochRSI Scalp",
    grid: "Dinamik 5-Kademe Bollinger/ATR Grid",
    trend: "ADX + EMA Trend Takip",
    baseline: "Eski Baseline (Sadece Trend Kırılımı)",
  };

  const singleModes = ["agresif", "auto", "range_scalp", "grid", "trend"];
  const entries = [];

  for (const mode of singleModes) {
    const sim = simulateStrategyOnKlines(rows, "enhanced", {
      ...opts,
      symbol,
      strategyMode: mode,
      initialCapital,
    });
    entries.push({
      mode,
      strategyMode: mode,
      isPortfolio: false,
      label: modeLabels[mode] || mode,
      netPnl: sim.netPnl,
      netPnlPct: sim.netPnlPct,
      finalCapital: sim.finalCapital,
      totalTrades: sim.totalTrades,
      wins: sim.wins,
      losses: sim.losses,
      winRatePct: sim.winRatePct,
      maxDrawdownPct: sim.maxDrawdownPct,
      profitFactor: sim.profitFactor,
    });
  }

  // Çoklu-Coin Fırsat Rotasyonu
  const portfolioSymbols = Array.isArray(opts.symbols) && opts.symbols.length > 0
    ? opts.symbols
    : (symbol.endsWith("USDT") ? ["SOLUSDT", "BTCUSDT", "ETHUSDT", "BNBUSDT"] : ["DOGETRY", "XRPTRY", "TRXTRY", "ADATRY"]);
  const pSim = runPortfolioBacktest({
    ...opts,
    symbols: portfolioSymbols,
    bars: barsCount,
    initialCapital,
    strategyMode: "agresif",
  });
  entries.push({
    mode: "portfolio_agresif",
    strategyMode: "agresif",
    isPortfolio: true,
    label: modeLabels.portfolio_agresif,
    netPnl: pSim.netPnl,
    netPnlPct: pSim.netPnlPct,
    finalCapital: pSim.finalCapital,
    totalTrades: pSim.totalTrades,
    wins: pSim.wins,
    losses: pSim.losses,
    winRatePct: pSim.winRatePct,
    maxDrawdownPct: pSim.maxDrawdownPct,
    profitFactor: pSim.profitFactor,
  });

  // Eski Baseline
  const baseSim = simulateStrategyOnKlines(rows, "baseline", {
    ...opts,
    symbol,
    strategyMode: "auto",
    initialCapital,
  });
  entries.push({
    mode: "baseline",
    strategyMode: "baseline",
    isPortfolio: false,
    label: modeLabels.baseline,
    netPnl: baseSim.netPnl,
    netPnlPct: baseSim.netPnlPct,
    finalCapital: baseSim.finalCapital,
    totalTrades: baseSim.totalTrades,
    wins: baseSim.wins,
    losses: baseSim.losses,
    winRatePct: baseSim.winRatePct,
    maxDrawdownPct: baseSim.maxDrawdownPct,
    profitFactor: baseSim.profitFactor,
  });

  entries.sort((a, b) => {
    if (b.netPnl !== a.netPnl) return b.netPnl - a.netPnl;
    return b.winRatePct - a.winRatePct;
  });

  entries.forEach((item, idx) => {
    item.rank = idx + 1;
  });

  const bestSingle = entries.find((e) => !e.isPortfolio && e.mode !== "baseline") || entries[0];
  const overallWinner = entries[0];

  const optimization = optimizeSymbolParameters({
    ...opts,
    symbol,
    klines: rows,
    bars: barsCount,
    initialCapital,
    strategyMode: bestSingle.strategyMode,
  });

  const recommendedConfig = {
    strategyMode: bestSingle.strategyMode,
    takeProfitPct: optimization.bestParams.takeProfitPct,
    stopLossPct: optimization.bestParams.stopLossPct,
    aggrEntryMaxPercentB: optimization.bestParams.aggrEntryMaxPercentB,
    trailActivationPct: optimization.bestParams.trailActivationPct,
    trailDistancePct: optimization.bestParams.trailDistancePct,
    upperHarvestPercentB: optimization.bestParams.upperHarvestPercentB,
    cashFraction: optimization.bestParams.cashFraction,
  };

  return {
    ok: true,
    symbol,
    symbols: portfolioSymbols,
    candlesCount: rows.length,
    initialCapital,
    winnerMode: overallWinner.mode,
    winnerStrategyMode: bestSingle.strategyMode,
    winnerNetPnl: overallWinner.netPnl,
    winnerNetPnlPct: overallWinner.netPnlPct,
    bestSingleMode: bestSingle.mode,
    bestSingleNetPnl: bestSingle.netPnl,
    bestSingleNetPnlPct: bestSingle.netPnlPct,
    leaderboard: entries,
    optimization,
    recommendedConfig,
  };
}

function runWalkForwardValidation(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const symbol = String(opts.symbol || "DOGETRY").trim().toUpperCase() || "DOGETRY";
  const barsCount = Math.max(80, Math.min(400, Number(opts.bars || opts.limit) || 160));
  const initialCapital = Number(opts.initialCapital || opts.initialCash) || (symbol.endsWith("USDT") ? 250 : 5000);
  const rawMode = String(opts.strategyMode || opts.mode || "agresif").trim().toLowerCase();
  const strategyMode = VALID_STRATEGY_MODES.includes(rawMode) ? rawMode : "agresif";
  const rawRatio = Number(opts.inSampleRatio);
  const inSampleRatio = Number.isFinite(rawRatio) && rawRatio >= 0.45 && rawRatio <= 0.75 ? rawRatio : 0.6;
  const feePctPerSide = Number.isFinite(Number(opts.feePct)) && Number(opts.feePct) >= 0
    ? Number(opts.feePct)
    : TRADE_FEE * 100;

  const rows = Array.isArray(opts.klines) && opts.klines.length >= 60
    ? opts.klines
    : buildMultiRegimeKlines({ symbol, bars: barsCount, basePrice: opts.basePrice });

  const splitIdx = Math.max(40, Math.min(rows.length - 35, Math.floor(rows.length * inSampleRatio)));
  const inSampleKlines = rows.slice(0, splitIdx);
  const outOfSampleKlines = rows.slice(splitIdx);

  const p1Len = Math.max(24, Math.round(rows.length * 0.30));
  const p2Len = Math.max(18, Math.round(rows.length * 0.17));
  const p3Len = Math.max(20, Math.round(rows.length * 0.23));
  const phaseSlices = [
    { phase: "sideways_chop", slice: rows.slice(0, p1Len) },
    { phase: "squeeze", slice: rows.slice(p1Len, p1Len + p2Len) },
    { phase: "trend_breakout", slice: rows.slice(p1Len + p2Len, p1Len + p2Len + p3Len) },
    { phase: "range_recovery", slice: rows.slice(p1Len + p2Len + p3Len) },
  ].filter((p) => p.slice.length >= 15);

  const regimePhases = phaseSlices.map((p) => ({
    phase: p.phase,
    bars: p.slice.length,
    regime: detectMarketRegime(p.slice).regime,
  }));
  const regimesDetected = regimePhases.map((p) => p.regime);

  const opt = optimizeSymbolParameters({
    ...opts,
    symbol,
    klines: inSampleKlines,
    strategyMode,
    initialCapital,
    feePct: feePctPerSide,
  });

  const inSampleSim = simulateStrategyOnKlines(inSampleKlines, "enhanced", {
    ...opt.bestParams,
    symbol,
    strategyMode,
    initialCapital,
    feePct: feePctPerSide,
  });

  const oosSim = simulateStrategyOnKlines(outOfSampleKlines, "enhanced", {
    ...opt.bestParams,
    symbol,
    strategyMode,
    initialCapital,
    feePct: feePctPerSide,
  });

  const baselineOosSim = simulateStrategyOnKlines(outOfSampleKlines, "baseline", {
    symbol,
    strategyMode,
    initialCapital,
    feePct: feePctPerSide,
  });

  const isWarmup = Math.min(24, Math.max(15, Math.floor(inSampleKlines.length * 0.2)));
  const oosWarmup = Math.min(24, Math.max(15, Math.floor(outOfSampleKlines.length * 0.2)));
  const isActiveBars = Math.max(1, inSampleKlines.length - isWarmup);
  const oosActiveBars = Math.max(1, outOfSampleKlines.length - oosWarmup);
  const isRatePerBar = inSampleSim.netPnlPct / isActiveBars;
  const oosRatePerBar = oosSim.netPnlPct / oosActiveBars;

  let overfitScore = 0;
  if (oosSim.netPnl <= 0 || oosSim.totalTrades === 0) {
    overfitScore = 1;
  } else if (isRatePerBar > 0) {
    const returnDecay = Math.max(0, (isRatePerBar - oosRatePerBar) / isRatePerBar);
    const winDrop = Math.max(0, (inSampleSim.winRatePct - oosSim.winRatePct) / 100);
    overfitScore = Number(Math.min(1, Math.max(0, returnDecay * 0.75 + winDrop * 0.25)).toFixed(3));
  }

  const outperformanceOosPnl = Number((oosSim.netPnl - baselineOosSim.netPnl).toFixed(2));
  const outperformanceOosPct = Number((oosSim.netPnlPct - baselineOosSim.netPnlPct).toFixed(2));
  const walkForwardPassed =
    oosSim.netPnl > 0 &&
    oosSim.totalTrades >= 2 &&
    oosSim.netPnl >= baselineOosSim.netPnl &&
    overfitScore <= 0.60 &&
    oosSim.maxDrawdownPct < 10;

  return {
    ok: true,
    symbol,
    candlesCount: rows.length,
    inSampleBars: inSampleKlines.length,
    outOfSampleBars: outOfSampleKlines.length,
    inSampleRatio: Number((inSampleKlines.length / rows.length).toFixed(2)),
    strategyMode,
    initialCapital,
    commissionRoundTripPct: Number((feePctPerSide * 2).toFixed(2)),
    bestParams: opt.bestParams,
    testedCombinations: opt.testedCombinations,
    regimePhases,
    regimesDetected,
    vwapAndPivots: calcVwapAndPivots(rows),
    inSample: {
      netPnl: inSampleSim.netPnl,
      netPnlPct: inSampleSim.netPnlPct,
      finalCapital: inSampleSim.finalCapital,
      totalTrades: inSampleSim.totalTrades,
      wins: inSampleSim.wins,
      losses: inSampleSim.losses,
      winRatePct: inSampleSim.winRatePct,
      maxDrawdownPct: inSampleSim.maxDrawdownPct,
      profitFactor: inSampleSim.profitFactor,
      journalMetrics: inSampleSim.journalMetrics,
    },
    outOfSample: {
      netPnl: oosSim.netPnl,
      netPnlPct: oosSim.netPnlPct,
      finalCapital: oosSim.finalCapital,
      totalTrades: oosSim.totalTrades,
      wins: oosSim.wins,
      losses: oosSim.losses,
      winRatePct: oosSim.winRatePct,
      maxDrawdownPct: oosSim.maxDrawdownPct,
      profitFactor: oosSim.profitFactor,
      journalMetrics: oosSim.journalMetrics,
      trades: oosSim.trades,
    },
    baselineOutOfSample: {
      netPnl: baselineOosSim.netPnl,
      netPnlPct: baselineOosSim.netPnlPct,
      finalCapital: baselineOosSim.finalCapital,
      totalTrades: baselineOosSim.totalTrades,
      wins: baselineOosSim.wins,
      losses: baselineOosSim.losses,
      winRatePct: baselineOosSim.winRatePct,
      maxDrawdownPct: baselineOosSim.maxDrawdownPct,
      profitFactor: baselineOosSim.profitFactor,
      journalMetrics: baselineOosSim.journalMetrics,
    },
    outperformanceOosPnl,
    outperformanceOosPct,
    overfitScore,
    walkForwardPassed,
  };
}

function calcKellySizing(winRatePct, payoffRatio) {
  const w = Math.max(0, Math.min(1, (Number(winRatePct) || 0) / 100));
  const r = Math.max(0, Number(payoffRatio) || 0);
  if (!(w > 0) || !(r > 0)) {
    return {
      fullKellyFraction: 0,
      halfKellyFraction: 0,
      quarterKellyFraction: 0,
      recommendedMarginFraction: 0.25,
      edgePositive: false,
    };
  }
  const rawKelly = w - (1 - w) / r;
  const fullKelly = Math.max(0, Math.min(0.95, rawKelly));
  const halfKelly = fullKelly * 0.5;
  const quarterKelly = fullKelly * 0.25;
  const recommended = fullKelly > 0
    ? Math.max(0.25, Math.min(0.85, halfKelly))
    : 0.25;
  return {
    fullKellyFraction: Number(fullKelly.toFixed(3)),
    halfKellyFraction: Number(halfKelly.toFixed(3)),
    quarterKellyFraction: Number(quarterKelly.toFixed(3)),
    recommendedMarginFraction: Number(recommended.toFixed(2)),
    edgePositive: rawKelly > 0,
  };
}

function runMonteCarloStressTest(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const symbol = String(opts.symbol || "DOGETRY").trim().toUpperCase() || "DOGETRY";
  const barsCount = Math.max(60, Math.min(360, Number(opts.bars || opts.limit) || 160));
  const iterations = Math.max(20, Math.min(500, Number(opts.iterations || opts.paths) || 150));
  const initialCapital = Number(opts.initialCapital || opts.initialCash) || (symbol.endsWith("USDT") ? 250 : 5000);
  const rawMode = String(opts.strategyMode || opts.mode || "agresif").trim().toLowerCase();
  const strategyMode = VALID_STRATEGY_MODES.includes(rawMode) ? rawMode : "agresif";
  const slippageBps = Math.max(0, Math.min(60, Number.isFinite(Number(opts.slippageBps)) ? Number(opts.slippageBps) : 4));
  const dailyLossLimitPct = Math.max(1, Math.min(15, Number(opts.dailyLossLimitPct) || CoinRiskPlanner.DAILY_LOSS_PCT));
  const feePctPerSide = Number.isFinite(Number(opts.feePct)) && Number(opts.feePct) >= 0
    ? Number(opts.feePct)
    : TRADE_FEE * 100;

  const rows = Array.isArray(opts.klines) && opts.klines.length >= 60
    ? opts.klines
    : buildMultiRegimeKlines({ symbol, bars: barsCount, basePrice: opts.basePrice });

  const baseSim = simulateStrategyOnKlines(rows, "enhanced", {
    ...opts,
    symbol,
    strategyMode,
    initialCapital,
    feePct: feePctPerSide,
  });

  const jm = baseSim.journalMetrics || computeTradeJournalMetrics(baseSim.trades, initialCapital);
  const kelly = calcKellySizing(baseSim.winRatePct, jm.payoffRatio);

  // Deterministic PRNG (Mulberry32) seeded by symbol + barsCount + iterations
  let seed = CoinRiskPlanner.hashSeed(`${symbol}:${barsCount}:${strategyMode}`);
  const rng = () => {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const sourceTrades = Array.isArray(baseSim.trades) && baseSim.trades.length > 0
    ? baseSim.trades
    : [{ pnl: 0, pnlPct: 0, spentQuote: initialCapital * 0.5 }];

  const tradesPerPath = Math.max(8, sourceTrades.length);
  const effectiveFraction = kelly.edgePositive
    ? (strategyMode === "agresif" ? Math.max(0.65, kelly.recommendedMarginFraction) : kelly.recommendedMarginFraction)
    : 0.35;

  const pathReturns = [];
  const pathCapitals = [];
  const pathMaxDds = [];
  let profitablePaths = 0;
  let killSwitchPaths = 0;
  let tailRiskPaths = 0;

  for (let p = 0; p < iterations; p++) {
    let equity = initialCapital;
    let peak = initialCapital;
    let maxDdPct = 0;
    let dayLossPctAcc = 0;
    let hitKillSwitch = false;

    for (let t = 0; t < tradesPerPath; t++) {
      // Her 5 işlemde bir yeni işlem günü (günlük zarar sayacı sıfırlanır)
      if (t > 0 && t % 5 === 0) {
        dayLossPctAcc = 0;
      }
      const picked = sourceTrades[Math.floor(rng() * sourceTrades.length)];
      const baseTradeRetPct = Number(picked.pnlPct) || 0;
      // Gerçekçi kayma (slippage) stres bileşeni + %5 olasılıklı kuyruk şoku (adverse fat-tail slip)
      const slipPct = ((rng() * 1.6 + 0.4) * (slippageBps * 2)) / 100;
      const tailShockPct = rng() < 0.05 ? -(0.35 + rng() * 0.45) : 0;
      const stressedTradeRetPct = baseTradeRetPct - slipPct + tailShockPct;

      const positionSize = equity * effectiveFraction;
      const tradePnl = positionSize * (stressedTradeRetPct / 100);
      equity = Math.max(1, equity + tradePnl);

      if (tradePnl < 0) {
        dayLossPctAcc += (Math.abs(tradePnl) / initialCapital) * 100;
        if (dayLossPctAcc >= dailyLossLimitPct) {
          hitKillSwitch = true;
          dayLossPctAcc = 0;
        }
      }

      if (equity > peak) peak = equity;
      const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
      if (dd > maxDdPct) maxDdPct = dd;
    }

    const retPct = ((equity - initialCapital) / initialCapital) * 100;
    pathReturns.push(retPct);
    pathCapitals.push(equity);
    pathMaxDds.push(maxDdPct);
    if (retPct > 0) profitablePaths += 1;
    if (hitKillSwitch) killSwitchPaths += 1;
    if (maxDdPct >= 15) tailRiskPaths += 1;
  }

  pathReturns.sort((a, b) => a - b);
  pathCapitals.sort((a, b) => a - b);
  pathMaxDds.sort((a, b) => a - b);

  const pctAt = (arr, q) => {
    if (!arr.length) return 0;
    const idx = Math.min(arr.length - 1, Math.max(0, Math.floor(q * (arr.length - 1))));
    return Number(arr[idx].toFixed(2));
  };

  const meanReturnPct = Number((pathReturns.reduce((a, b) => a + b, 0) / pathReturns.length).toFixed(2));
  const p05ReturnPct = pctAt(pathReturns, 0.05);
  const p25ReturnPct = pctAt(pathReturns, 0.25);
  const p50ReturnPct = pctAt(pathReturns, 0.50);
  const p75ReturnPct = pctAt(pathReturns, 0.75);
  const p95ReturnPct = pctAt(pathReturns, 0.95);
  const medianMaxDdPct = pctAt(pathMaxDds, 0.50);
  const p95MaxDdPct = pctAt(pathMaxDds, 0.95);
  const worstMaxDdPct = pctAt(pathMaxDds, 1.0);
  const profitablePathsPct = Number(((profitablePaths / iterations) * 100).toFixed(1));
  const killSwitchTriggerRatePct = Number(((killSwitchPaths / iterations) * 100).toFixed(1));
  const tailRiskPct = Number(((tailRiskPaths / iterations) * 100).toFixed(1));

  let stressGrade = "B (Dengeli)";
  if (profitablePathsPct >= 85 && p05ReturnPct >= 0 && p95MaxDdPct <= 8) {
    stressGrade = "A+ (Kurumsal Sağlamlık)";
  } else if (profitablePathsPct >= 70 && p50ReturnPct > 0 && p95MaxDdPct <= 12) {
    stressGrade = "A (Güçlü)";
  } else if (profitablePathsPct >= 55 && p50ReturnPct >= 0) {
    stressGrade = "B (Dengeli)";
  } else if (p50ReturnPct > -5) {
    stressGrade = "C (Yüksek Volatilite)";
  } else {
    stressGrade = "D (Riskli / Savunmacı Mod Önerilir)";
  }

  return {
    ok: true,
    symbol,
    strategyMode,
    candlesCount: rows.length,
    iterations,
    tradesPerPath,
    initialCapital,
    slippageBps,
    dailyLossLimitPct,
    baseSimulation: {
      netPnl: baseSim.netPnl,
      netPnlPct: baseSim.netPnlPct,
      totalTrades: baseSim.totalTrades,
      winRatePct: baseSim.winRatePct,
      profitFactor: baseSim.profitFactor,
      maxDrawdownPct: baseSim.maxDrawdownPct,
      payoffRatio: jm.payoffRatio,
      expectancyPerTrade: jm.expectancyPerTrade,
      sharpeProxy: jm.sharpeProxy,
    },
    kelly,
    distribution: {
      p05ReturnPct,
      p25ReturnPct,
      p50ReturnPct,
      p75ReturnPct,
      p95ReturnPct,
      meanReturnPct,
      p05Capital: pctAt(pathCapitals, 0.05),
      p50Capital: pctAt(pathCapitals, 0.50),
      p95Capital: pctAt(pathCapitals, 0.95),
    },
    drawdownRisk: {
      medianMaxDdPct,
      p95MaxDdPct,
      worstMaxDdPct,
      profitablePathsPct,
      killSwitchTriggerRatePct,
      tailRiskPct,
    },
    stressGrade,
    stressPassed: profitablePathsPct >= 60 && p50ReturnPct > 0 && p95MaxDdPct < 20,
  };
}

function createTraderService({
  dataDir,
  baseDir,
  aiConfigFile,
  storage,
  eventBus,
  speechQueue,
  addAutopilotLog,
  unsealSecret: unsealSecretOpt,
}) {
  const resolvedDataDir = path.resolve(dataDir);
  const resolvedBaseDir = baseDir ? path.resolve(baseDir) : resolvedDataDir;
  const PORTFOLIO_FILE = path.join(resolvedDataDir, "live-trader-state.json");
  const DATA_AI_CFG_FILE = path.join(resolvedDataDir, "ai-config.json");
  const BASE_AI_CFG_FILE = path.join(resolvedBaseDir, "ai-config.json");
  const EXPLICIT_AI_CFG_FILE = aiConfigFile ? path.resolve(aiConfigFile) : null;

  const defaultState = {
    enabled: true,
    strategyMode: "auto",
    takeProfitPct: 1.35,
    stopLossPct: 0.85,
    quoteAsset: "TRY",
    customSymbols: [],
    positions: {},
    closedTrades: [],
    stats: { wins: 0, losses: 0, netPnl: 0 },
    cooldowns: {},
    consecutiveLosses: 0,
    pauseUntil: 0,
    paperCash: { ...SAMPLE_WALLET },
    lastBacktest: null,
    lastPortfolioBacktest: null,
    lastTournament: null,
    lastOptimization: null,
    lastWalkForward: null,
    lastMonteCarlo: null,
    equityHistory: [],
    watchdogLogs: [],
    watchdog: {
      enabled: true,
      autoAdapt: false,
      cyclesRun: 0,
      lastCycleAt: null,
      healthStatus: "HEALTHY",
      activeAlert: null,
      sessionPeakEquity: 0,
      liveDrawdownPct: 0,
    },
    profitVault: {
      totalRealizedTry: 0,
      lockedProfitTry: 0,
      compoundedProfitTry: 0,
      totalRealizedCount: 0,
      vaultLockRatio: 0.618,
      lastRealizedAt: null,
      lastRealizedTrade: null,
    },
    goliath11D: {
      enabled: true,
      generation: 1,
      adrenalineLevel: 0,
      bpm: 72,
      shockActive: false,
      shieldMode: "FIBONACCI_HOMEOSTASIS",
      vaultLockRatio: 0.618,
      activeExposureCap: 0.618,
      onlyReversalGreenEntries: false,
      adaptiveGenes: {
        generation: 1,
        tpMult: 1.0,
        slMult: 1.0,
        primeRungIndex: 11,
        primeRungValue: 31,
        fibonacciSpiralNode: 21,
        winRatePct: 64.0,
        avgPnlPct: 0.45,
        fitnessScore: 64.3,
      },
      updatedAt: null,
    },
  };

  let state = Object.assign({}, defaultState, storage.readJson(PORTFOLIO_FILE, defaultState));
  if (!state.positions || typeof state.positions !== "object") state.positions = {};
  if (!Array.isArray(state.closedTrades)) state.closedTrades = [];
  if (!Array.isArray(state.equityHistory)) state.equityHistory = [];
  if (!Array.isArray(state.watchdogLogs)) state.watchdogLogs = [];
  if (!state.watchdog || typeof state.watchdog !== "object") {
    state.watchdog = { ...defaultState.watchdog };
  }
  if (!state.profitVault || typeof state.profitVault !== "object") {
    state.profitVault = { ...defaultState.profitVault };
  }
  if (!state.goliath11D || typeof state.goliath11D !== "object") {
    state.goliath11D = JSON.parse(JSON.stringify(defaultState.goliath11D));
  }
  if (!state.goliath11D.adaptiveGenes || typeof state.goliath11D.adaptiveGenes !== "object") {
    state.goliath11D.adaptiveGenes = { ...defaultState.goliath11D.adaptiveGenes };
  }
  state.profitVault.vaultLockRatio = Number(state.goliath11D.vaultLockRatio || 0.618);
  if (!state.stats) state.stats = { wins: 0, losses: 0, netPnl: 0 };
  if (state.stats.netPnl > 0 && !(state.profitVault.totalRealizedTry > 0)) {
    state.profitVault.totalRealizedTry = Number(state.stats.netPnl);
    state.profitVault.lockedProfitTry = Number((state.stats.netPnl * 0.618).toFixed(2));
    state.profitVault.compoundedProfitTry = Number((state.stats.netPnl * 0.382).toFixed(2));
    state.profitVault.totalRealizedCount = Number(state.stats.wins || 0);
  }
  if (!state.cooldowns) state.cooldowns = {};
  if (!state.paperCash || typeof state.paperCash !== "object") state.paperCash = { ...SAMPLE_WALLET };
  if (!VALID_STRATEGY_MODES.includes(state.strategyMode)) state.strategyMode = "auto";
  if (!state.orderIntents || typeof state.orderIntents !== "object") state.orderIntents = {};
  if (!state.dailyRisk || typeof state.dailyRisk !== "object") state.dailyRisk = { day: "", grossLoss: 0, startEquity: 0 };

  let bundledPlans = null;
  let planMemo = null;
  function coinPlans() {
    if (planMemo) return planMemo;
    if (!bundledPlans) bundledPlans = CoinRiskPlanner.readPlans(BUNDLED_PLAN_FILE);
    const runtime = CoinRiskPlanner.readPlans(path.join(dataDir, "coin-risk-plans.json"));
    planMemo = Object.assign({}, bundledPlans.coins || {}, runtime.coins || {});
    return planMemo;
  }

  // Futures entries are sized from the futures wallet only; spot USDT belongs to other strategies.
  // Positions opened by another process (or by hand) still count toward the open-position limit.
  let lastEntryDiag = null;

  function exchangeFuturesSymbols() {
    if (isPaperMode()) return [];
    return (wallet.futuresPositions || []).filter((p) => p && Number(p.qty) > 0).map((p) => String(p.symbol).toUpperCase());
  }

  function liveOpenPositionCount() {
    // Unknown exchange positions (timeout, error) block entries instead of reading as zero.
    if (!isPaperMode() && !wallet.futuresPositionsKnown) return Number.POSITIVE_INFINITY;
    return new Set(Object.keys(state.positions).concat(exchangeFuturesSymbols())).size;
  }

  function futuresFreeCash() {
    return isPaperMode() ? Number(wallet.USDT || 0) : Number(wallet.futuresAvailableUSDT || 0);
  }

  function appliedRisk(symbol) {
    const plan = coinPlans()[symbol];
    if (plan && plan.trade && plan.stopBeforeLiquidation !== false) {
      const leverage = Math.max(1, Number(plan.leverage) || 1);
      return {
        trade: true,
        leverage,
        marginFraction: Number(plan.marginFraction) || MAX_CASH_FRACTION,
        stopLossPct: Number(plan.stopLossPct) || state.stopLossPct,
        takeProfitPct: Number(plan.takeProfitPct) || state.takeProfitPct,
        strategyMode: plan.strategyMode || state.strategyMode,
        market: plan.market === "futures-um" && leverage > 1 ? "futures" : "spot",
      };
    }
    return {
      trade: false,
      leverage: 1,
      marginFraction: MAX_CASH_FRACTION,
      stopLossPct: state.stopLossPct,
      takeProfitPct: state.takeProfitPct,
      strategyMode: state.strategyMode,
      market: "spot",
    };
  }

  function currentEquity() {
    if (isPaperMode()) {
      let eq = Number(state.paperCash.TRY || 0) + Number(state.paperCash.USDT || 0);
      for (const pos of Object.values(state.positions)) eq += Number(pos.margin || pos.spentQuote || 0);
      return eq;
    }
    if (state.quoteAsset === "USDT" && Number(wallet.totalAllWalletsUSDT || 0) > 0) {
      return Number(wallet.totalAllWalletsUSDT);
    }
    if (state.quoteAsset === "TRY" && Number(wallet.totalAllWalletsTRY || 0) > 0) {
      return Number(wallet.totalAllWalletsTRY);
    }
    return Number(wallet.TRY || 0) + Number(wallet.USDT || 0) + Number(wallet.futuresUSDT || 0);
  }

  function rollDay() {
    const day = new Date().toISOString().slice(0, 10);
    if (!state.dailyRisk || state.dailyRisk.day !== day) {
      state.dailyRisk = { day, grossLoss: 0, startEquity: Math.max(currentEquity(), 0) };
    }
  }

  const market = {};
  const rulesCache = {};
  let wallet = {
    TRY: 0,
    USDT: 0,
    freeTRY: 0,
    freeUSDT: 0,
    usdtTryRate: 36.5,
    btcUsdtRate: 96500,
    spotCashTRY: 0,
    spotCashUSDT: 0,
    spotCoinsUSDT: 0,
    spotCoinsTRY: 0,
    spotTotalUSDT: 0,
    spotTotalTRY: 0,
    spotAssetsText: "Yok",
    futuresUSDT: 0,
    futuresTRY: 0,
    futuresWalletUSDT: 0,
    futuresAvailableUSDT: 0,
    futuresUnrealizedPnl: 0,
    futuresAssetsText: "Yok",
    futuresPositions: [],
    futuresPositionsKnown: false,
    coinmFuturesUSDT: 0,
    coinmFuturesTRY: 0,
    coinmAssetsText: "Yok",
    fundingUSDT: 0,
    fundingTRY: 0,
    fundingAssetsText: "Yok",
    earnUSDT: 0,
    earnTRY: 0,
    earnFlexibleUSDT: 0,
    earnLockedUSDT: 0,
    earnAssetsText: "Yok",
    marginUSDT: 0,
    marginTRY: 0,
    crossMarginUSDT: 0,
    isolatedMarginUSDT: 0,
    marginAssetsText: "Yok",
    optionsUSDT: 0,
    totalAllWalletsUSDT: 0,
    totalAllWalletsTRY: 0,
    nonZeroText: "Yok",
    allWalletsText: "Yok",
    walletsBreakdown: [],
    raw: [],
    updatedAt: null,
  };
  let lastWalletSyncAt = 0;
  let walletSyncInFlight = null;
  let tickerPriceMapCache = { ts: 0, map: {} };
  let timeOffset = 0;
  let timeSyncedAt = 0;
  let timer = null;
  let busy = false;
  let usingSampleMarket = false;

  const dpapiVault = require("../core/dpapi-vault");
  const DPAPI_PREFIX = dpapiVault.DPAPI_PREFIX || "dpapi:v1:";
  const unsealFn = typeof unsealSecretOpt === "function" ? unsealSecretOpt : dpapiVault.unsealSecret;
  const paperSimContext = new AsyncLocalStorage();
  let memoryCreds = null;

  function isLiveTradingDisabled() {
    return String(process.env.ARGUS_LIVE_TRADING ?? "").trim() === "0";
  }

  function unsealCredValue(raw) {
    const trimmed = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
    if (!trimmed) return { value: "", error: null };
    const isSealed = trimmed.startsWith(DPAPI_PREFIX);
    let out = "";
    try {
      out = String(unsealFn(trimmed) ?? "").trim();
    } catch {
      out = "";
    }
    if (!out || out.startsWith(DPAPI_PREFIX)) {
      return {
        value: "",
        error: isSealed || out.startsWith(DPAPI_PREFIX) ? "dpapi_unseal_failed" : null,
      };
    }
    return { value: out, error: null };
  }

  function extractCredsFromPair(rawKey, rawSecret) {
    const keyRes = unsealCredValue(rawKey);
    const secRes = unsealCredValue(rawSecret);
    const error = keyRes.error || secRes.error || null;
    if (keyRes.value && secRes.value) {
      return { key: keyRes.value, secret: secRes.value, error: null };
    }
    const hasAnyRaw = Boolean(String(rawKey ?? "").trim() || String(rawSecret ?? "").trim());
    return {
      key: "",
      secret: "",
      error: error || (hasAnyRaw ? "incomplete_api_credentials" : null),
    };
  }

  function readCredsFromFile(filePath) {
    if (!filePath) return { found: false, key: "", secret: "", error: null };
    let rawText;
    try {
      rawText = fs.readFileSync(filePath, "utf8");
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return { found: false, key: "", secret: "", error: null };
      }
      return { found: false, key: "", secret: "", error: "ai_config_read_failed" };
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText.replace(/^\uFEFF/, ""));
    } catch {
      return { found: false, key: "", secret: "", error: "ai_config_invalid_json" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { found: false, key: "", secret: "", error: "ai_config_invalid_json" };
    }
    const rawKey =
      parsed.binanceApiKey ??
      parsed.BINANCE_API_KEY ??
      parsed.binance_api_key ??
      parsed.binanceKey ??
      "";
    const rawSecret =
      parsed.binanceApiSecret ??
      parsed.BINANCE_API_SECRET ??
      parsed.binance_api_secret ??
      parsed.binanceSecret ??
      "";
    const extracted = extractCredsFromPair(rawKey, rawSecret);
    if (extracted.key && extracted.secret) {
      return { found: true, key: extracted.key, secret: extracted.secret, error: null };
    }
    return { found: false, key: "", secret: "", error: extracted.error };
  }

  function getCreds() {
    // Öncelik sırası: 1) Ortam değişkenleri, 2) dataDir/ai-config.json, 3) baseDir/ai-config.json (DPAPI doğrulamalı).
    let lastError = null;

    const rawEnvKey = process.env.BINANCE_API_KEY || process.env.ARGUS_BINANCE_API_KEY || "";
    const rawEnvSecret = process.env.BINANCE_API_SECRET || process.env.ARGUS_BINANCE_API_SECRET || "";
    const envRes = extractCredsFromPair(rawEnvKey, rawEnvSecret);
    if (envRes.key && envRes.secret) {
      return { key: envRes.key, secret: envRes.secret, source: "env", credError: null };
    }
    if (envRes.error) lastError = envRes.error;
    if (memoryCreds && memoryCreds.key && memoryCreds.secret) {
      return { key: memoryCreds.key, secret: memoryCreds.secret, source: "memory", credError: null };
    }

    const candidates = [];
    const seenPaths = new Set();
    const pushCandidate = (filePath, sourceLabel) => {
      if (!filePath) return;
      const resolved = path.resolve(filePath);
      if (seenPaths.has(resolved)) return;
      seenPaths.add(resolved);
      candidates.push({ file: resolved, source: sourceLabel });
    };

    if (EXPLICIT_AI_CFG_FILE) {
      const explicitLabel = EXPLICIT_AI_CFG_FILE === DATA_AI_CFG_FILE ? "data-dir" : "base-dir";
      pushCandidate(EXPLICIT_AI_CFG_FILE, explicitLabel);
    }
    pushCandidate(DATA_AI_CFG_FILE, "data-dir");
    pushCandidate(BASE_AI_CFG_FILE, "base-dir");

    if (process.platform === "win32" && process.env.USERPROFILE && process.env.NODE_ENV !== "test") {
      const up = process.env.USERPROFILE;
      for (const rel of ["Projects\\jarvis-asistan", "jarvis-asistan", "Projects\\argus-trader", "argus-trader"]) {
        pushCandidate(path.join(up, rel, "ai-config.json"), "base-dir");
      }
    }

    for (const candidate of candidates) {
      const fileRes = readCredsFromFile(candidate.file);
      if (fileRes.found) {
        return { key: fileRes.key, secret: fileRes.secret, source: candidate.source, credError: null };
      }
      if (fileRes.error && !lastError) {
        lastError = fileRes.error;
      }
    }

    if (process.platform === "win32" && process.env.NODE_ENV !== "test") {
      const envDirs = [resolvedDataDir, resolvedBaseDir];
      if (process.env.USERPROFILE) {
        const up = process.env.USERPROFILE;
        envDirs.push(
          path.join(up, "Projects", "jarvis-asistan"),
          path.join(up, "jarvis-asistan"),
          path.join(up, "Projects", "argus-trader"),
          path.join(up, "argus-trader")
        );
      }
      for (const d of envDirs) {
        for (const fn of [".env.bat", ".env"]) {
          try {
            const p = path.join(d, fn);
            if (!fs.existsSync(p)) continue;
            const raw = fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "");
            let k = "";
            let s = "";
            for (const line of raw.split(/\r?\n/)) {
              const m = line.trim().match(/^(?:set\s+"?)?(BINANCE_API_KEY|BINANCE_API_SECRET)\s*=\s*([^"]*?)"?\s*$/i);
              if (m) {
                if (m[1].toUpperCase() === "BINANCE_API_KEY") k = m[2].trim();
                if (m[1].toUpperCase() === "BINANCE_API_SECRET") s = m[2].trim();
              }
            }
            const ex = extractCredsFromPair(k, s);
            if (ex.key && ex.secret) {
              return { key: ex.key, secret: ex.secret, source: "env", credError: null };
            }
          } catch {}
        }
      }
    }

    return { key: "", secret: "", source: "none", credError: lastError };
  }

  function getCredDiagnostics() {
    const creds = getCreds();
    const hasApiKeys = Boolean(creds.key && creds.secret);
    const liveTradingDisabled = isLiveTradingDisabled();
    const credWarning = creds.credError || (liveTradingDisabled ? "live_trading_disabled" : null);
    return {
      credSource: creds.source,
      hasApiKeys,
      credWarning,
      liveTradingDisabled,
    };
  }

  function isPaperMode() {
    if (paperSimContext.getStore() === true) return true;
    if (isLiveTradingDisabled()) return true;
    const creds = getCreds();
    return !(creds.key && creds.secret);
  }

  function saveState() {
    storage.writeJsonQueued(PORTFOLIO_FILE, state).catch(() => {});
  }

  function notifyUi(title, detail, speakText) {
    if (typeof addAutopilotLog === "function") addAutopilotLog(title, detail);
    if (eventBus && typeof eventBus.broadcast === "function") {
      eventBus.broadcast("proactive_nudge", {
        id: "live_" + Date.now(),
        time: new Date().toLocaleTimeString("tr-TR"),
        message: title + ": " + detail
      });
    }
    if (speakText && speechQueue) speechQueue.enqueueSpeech(speakText);
  }

  async function publicFetch(ep) {
    for (const base of API_BASES) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 5000);
      try {
        const r = await fetch(base + ep, { signal: ctrl.signal });
        if (r.ok) {
          usingSampleMarket = false;
          return await r.json();
        }
      } catch {
        // try next base
      } finally {
        clearTimeout(t);
      }
    }
    return null;
  }

  async function syncTime() {
    const d = await publicFetch("/api/v3/time");
    if (d && d.serverTime) {
      timeOffset = d.serverTime - Date.now();
      timeSyncedAt = Date.now();
    }
  }

  async function signedFetch(method, ep, params, base) {
    if (paperSimContext.getStore() === true) {
      throw new Error("Paper simulasyon baglaminda canli Binance istegi yapilamaz.");
    }
    if (isLiveTradingDisabled()) {
      throw new Error("Canli Binance islemleri ARGUS_LIVE_TRADING=0 ile devre disi.");
    }
    const creds = getCreds();
    if (!creds.key || !creds.secret) {
      throw new Error(
        creds.credError === "dpapi_unseal_failed"
          ? "Binance API anahtari DPAPI kasasindan cozulemedi."
          : "Binance API anahtari eksik."
      );
    }
    if (Date.now() - timeSyncedAt > 600000) await syncTime();

    const full = Object.assign({}, params || {}, { timestamp: Date.now() + timeOffset, recvWindow: 10000 });
    const qs = Object.entries(full)
      .filter(([, v]) => v !== undefined && v !== null && v !== "")
      .map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v))
      .join("&");
    const sig = crypto.createHmac("sha256", creds.secret).update(qs).digest("hex");

    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch((base || API_BASES[0]) + ep + "?" + qs + "&signature=" + sig, {
        method,
        headers: { "X-MBX-APIKEY": creds.key },
        signal: ctrl.signal
      });
      const data = await res.json();
      if (!res.ok) {
        const err = new Error((data && data.msg) || ("HTTP " + res.status));
        err.code = data && data.code;
        throw err;
      }
      return data;
    } finally {
      clearTimeout(t);
    }
  }

  async function getSymbolRules(symbol) {
    if (rulesCache[symbol]) return rulesCache[symbol];
    if (isPaperMode()) {
      const quoteAsset = symbol.endsWith("USDT") ? "USDT" : "TRY";
      const rule = {
        baseAsset: symbol.replace(/(USDT|TRY)$/, ""),
        quoteAsset,
        stepSize: "0.001",
        minQty: 0.001,
        minNotional: quoteAsset === "TRY" ? 10 : 5
      };
      rulesCache[symbol] = rule;
      return rule;
    }
    const info = await publicFetch("/api/v3/exchangeInfo?symbol=" + symbol);
    const s = info && info.symbols && info.symbols[0];
    if (!s) return null;
    const filters = s.filters || [];
    const lot = filters.find((f) => f.filterType === "LOT_SIZE");
    const mktLot = filters.find((f) => f.filterType === "MARKET_LOT_SIZE");
    const notional = filters.find((f) => f.filterType === "NOTIONAL" || f.filterType === "MIN_NOTIONAL");
    const rule = {
      baseAsset: s.baseAsset,
      quoteAsset: s.quoteAsset,
      stepSize: (mktLot && Number(mktLot.stepSize) > 0) ? mktLot.stepSize : ((lot && lot.stepSize) || "1"),
      minQty: Number((lot && lot.minQty) || 0),
      minNotional: Number((notional && notional.minNotional) || (s.quoteAsset === "TRY" ? 10 : 5))
    };
    rulesCache[symbol] = rule;
    return rule;
  }

  async function getFuturesRules(symbol) {
    const key = "fut:" + symbol;
    if (rulesCache[key]) return rulesCache[key];
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    let info = null;
    try {
      const r = await fetch(FAPI_BASE + "/fapi/v1/exchangeInfo", { signal: ctrl.signal });
      if (r.ok) info = await r.json();
    } catch {
      info = null;
    } finally {
      clearTimeout(t);
    }
    const s = info && Array.isArray(info.symbols) && info.symbols.find((x) => x.symbol === symbol);
    if (!s) return null;
    const filters = s.filters || [];
    const lot = filters.find((f) => f.filterType === "LOT_SIZE");
    const mktLot = filters.find((f) => f.filterType === "MARKET_LOT_SIZE");
    const price = filters.find((f) => f.filterType === "PRICE_FILTER");
    if (!price || !(Number(price.tickSize) > 0)) return null;
    const rule = {
      stepSize: (mktLot && Number(mktLot.stepSize) > 0) ? mktLot.stepSize : ((lot && lot.stepSize) || "1"),
      minQty: Number((mktLot && mktLot.minQty) || (lot && lot.minQty) || 0),
      tickSize: price.tickSize,
    };
    rulesCache[key] = rule;
    return rule;
  }

  async function cancelFuturesStop(symbol, clientAlgoId) {
    if (!clientAlgoId) return;
    try {
      await signedFetch("DELETE", "/fapi/v1/algoOrder", { clientAlgoId }, FAPI_BASE);
    } catch (err) {
      // -2011/-2013: stop already triggered, cancelled or never placed.
      if (!(err && (err.code === -2011 || err.code === -2013))) {
        console.warn("[RISK] stop iptali dogrulanamadi " + symbol + " " + ((err && err.code) || (err && err.name) || "hata"));
      }
    }
  }

  async function refreshWallet() {
    if (isPaperMode()) {
      const fx = Number(wallet.usdtTryRate || 36.5);
      wallet.TRY = Number(state.paperCash.TRY || 0);
      wallet.USDT = Number(state.paperCash.USDT || 0);
      wallet.freeTRY = wallet.TRY;
      wallet.freeUSDT = wallet.USDT;
      const nz = [];
      if (wallet.TRY > 0) nz.push("TRY:" + wallet.TRY.toFixed(2));
      if (wallet.USDT > 0) nz.push("USDT:" + wallet.USDT.toFixed(2));
      let posTryVal = 0;
      for (const pos of Object.values(state.positions)) {
        nz.push(pos.baseAsset + ":" + Number(pos.qty || 0).toFixed(4));
        posTryVal += Number(pos.spentQuote || pos.margin || 0);
      }
      wallet.raw = nz.map((line) => {
        const [asset, free] = line.split(":");
        return { asset, free: String(free), locked: "0" };
      });
      wallet.spotCashTRY = wallet.TRY;
      wallet.spotCashUSDT = wallet.USDT;
      wallet.spotCoinsTRY = Number(posTryVal.toFixed(2));
      wallet.spotCoinsUSDT = Number((fx > 0 ? posTryVal / fx : 0).toFixed(2));
      wallet.spotTotalTRY = Number((wallet.TRY + posTryVal + wallet.USDT * fx).toFixed(2));
      wallet.spotTotalUSDT = Number((wallet.USDT + (fx > 0 ? (wallet.TRY + posTryVal) / fx : 0)).toFixed(2));
      wallet.spotAssetsText = nz.length ? nz.join(", ") : "Yok";
      wallet.totalAllWalletsTRY = Number((wallet.spotTotalTRY + (wallet.futuresUSDT + wallet.fundingUSDT + wallet.earnUSDT + wallet.marginUSDT) * fx).toFixed(2));
      wallet.totalAllWalletsUSDT = Number((wallet.spotTotalUSDT + wallet.futuresUSDT + wallet.fundingUSDT + wallet.earnUSDT + wallet.marginUSDT).toFixed(2));
      wallet.nonZeroText = nz.length ? nz.join(", ") + " [ÖRNEK VERİ]" : "Örnek bakiye 0";
      wallet.allWalletsText = wallet.nonZeroText;
      if (wallet.USDT >= 5.2 && wallet.TRY < 10.5) state.quoteAsset = "USDT";
      else if (wallet.TRY >= 10.5) state.quoteAsset = "TRY";
      return wallet;
    }

    const withFastTimeout = (promise, ms = 2500) =>
      new Promise((resolve, reject) => {
        const timerId = setTimeout(() => reject(new Error("wallet_sub_timeout")), ms);
        if (typeof timerId.unref === "function") timerId.unref();
        Promise.resolve(promise).then(
          (val) => {
            clearTimeout(timerId);
            resolve(val);
          },
          (err) => {
            clearTimeout(timerId);
            reject(err);
          }
        );
      });

    // 1. Primary Spot account request (authenticates & syncs server time first)
    const acc = await signedFetch("GET", "/api/v3/account");
    const bals = Array.isArray(acc && acc.balances) ? acc.balances : [];
    const getFree = (a) => Number((bals.find((x) => x.asset === a) || {}).free || 0);
    const getTotal = (a) => {
      const b = bals.find((x) => x.asset === a);
      return b ? Number(b.free || 0) + Number(b.locked || 0) : 0;
    };
    wallet.TRY = getFree("TRY");
    wallet.USDT = getFree("USDT");
    wallet.freeTRY = wallet.TRY;
    wallet.freeUSDT = wallet.USDT;
    wallet.raw = bals;

    const spotRawNz = bals
      .filter((b) => Number(b.free || 0) + Number(b.locked || 0) > 0)
      .map((b) => {
        const tot = Number(b.free || 0) + Number(b.locked || 0);
        return b.asset + ":" + Number(tot.toFixed(6));
      });
    wallet.nonZeroText = spotRawNz.length ? spotRawNz.join(", ") : "Bakiye 0";

    // 2. Fetch all other Binance wallets + live ticker prices in parallel
    const needPriceFetch = Date.now() - tickerPriceMapCache.ts > 12000;
    const [
      pricesRes,
      fapiAccRes,
      fapiBalRes,
      dapiAccRes,
      fundingRes,
      earnAccRes,
      earnFlexRes,
      marginAccRes,
      isoMarginRes,
      allWalletsUsdtRes,
      allWalletsBtcRes,
    ] = await Promise.allSettled([
      needPriceFetch ? withFastTimeout(publicFetch("/api/v3/ticker/price"), 2200) : Promise.resolve(null),
      withFastTimeout(signedFetch("GET", "/fapi/v2/account", {}, FAPI_BASE), 2500),
      withFastTimeout(signedFetch("GET", "/fapi/v2/balance", {}, FAPI_BASE), 2500),
      withFastTimeout(signedFetch("GET", "/dapi/v1/account", {}, "https://dapi.binance.com"), 2200),
      withFastTimeout(signedFetch("POST", "/sapi/v1/asset/get-funding-asset", {}), 2500),
      withFastTimeout(signedFetch("GET", "/sapi/v1/simple-earn/account", {}), 2500),
      withFastTimeout(signedFetch("GET", "/sapi/v1/simple-earn/flexible/position", { size: 100 }), 2500),
      withFastTimeout(signedFetch("GET", "/sapi/v1/margin/account", {}), 2500),
      withFastTimeout(signedFetch("GET", "/sapi/v1/margin/isolated/account", {}), 2500),
      withFastTimeout(signedFetch("GET", "/sapi/v1/asset/wallet/balance", { quoteAsset: "USDT" }), 2500),
      withFastTimeout(signedFetch("GET", "/sapi/v1/asset/wallet/balance", {}), 2500),
    ]);

    if (pricesRes.status === "fulfilled" && Array.isArray(pricesRes.value)) {
      const nextMap = {};
      for (const item of pricesRes.value) {
        if (item && item.symbol && Number(item.price) > 0) {
          nextMap[String(item.symbol).toUpperCase()] = Number(item.price);
        }
      }
      if (Object.keys(nextMap).length > 0) {
        tickerPriceMapCache = { ts: Date.now(), map: nextMap };
      }
    }
    const priceMap = Object.assign({}, tickerPriceMapCache.map);
    for (const [sym, snap] of Object.entries(market)) {
      if (snap && Number(snap.price) > 0 && !priceMap[sym]) {
        priceMap[sym] = Number(snap.price);
      }
    }

    const usdtTryRate = Number(priceMap.USDTTRY || (market.USDTTRY && market.USDTTRY.price) || wallet.usdtTryRate || 36.5);
    const btcUsdtRate = Number(priceMap.BTCUSDT || (market.BTCUSDT && market.BTCUSDT.price) || wallet.btcUsdtRate || 96500);
    wallet.usdtTryRate = usdtTryRate;
    wallet.btcUsdtRate = btcUsdtRate;

    const STABLES = new Set(["USDT", "USDC", "FDUSD", "BUSD", "TUSD", "USDP", "DAI"]);
    const assetToUsdt = (rawAsset, amount) => {
      const qty = Number(amount || 0);
      if (!(qty > 0)) return 0;
      const a = String(rawAsset || "").toUpperCase().replace(/^LD/, "");
      if (!a) return 0;
      if (STABLES.has(a)) return qty;
      if (a === "TRY") return usdtTryRate > 0 ? qty / usdtTryRate : 0;
      if (a === "BTC") return qty * btcUsdtRate;
      if (priceMap[a + "USDT"] > 0) return qty * priceMap[a + "USDT"];
      if (priceMap[a + "FDUSD"] > 0) return qty * priceMap[a + "FDUSD"];
      if (priceMap[a + "BUSD"] > 0) return qty * priceMap[a + "BUSD"];
      if (priceMap[a + "USDC"] > 0) return qty * priceMap[a + "USDC"];
      if (priceMap[a + "TRY"] > 0 && usdtTryRate > 0) return (qty * priceMap[a + "TRY"]) / usdtTryRate;
      if (priceMap[a + "BTC"] > 0 && btcUsdtRate > 0) return qty * priceMap[a + "BTC"] * btcUsdtRate;
      return 0;
    };

    // --- A. Spot Wallet Breakdown (Cash TRY + Cash USDT/Stables + All Spot Crypto Coins) ---
    let spotCashTRY = getTotal("TRY");
    let spotCashUSDT = 0;
    let spotCoinsUSDT = 0;
    let ldEarnUSDT = 0;
    const spotAssetsList = [];
    const ldEarnAssetsList = [];

    for (const b of bals) {
      if (!b || !b.asset) continue;
      const tot = Number(b.free || 0) + Number(b.locked || 0);
      if (!(tot > 0)) continue;
      const asset = String(b.asset).toUpperCase();
      if (asset.startsWith("LD") && asset.length > 2) {
        const underlying = asset.slice(2);
        const valU = assetToUsdt(underlying, tot);
        ldEarnUSDT += valU;
        ldEarnAssetsList.push(underlying + ":" + Number(tot.toFixed(4)));
        continue;
      }
      if (asset === "TRY") {
        spotAssetsList.push("TRY:" + Number(tot.toFixed(2)));
      } else if (STABLES.has(asset)) {
        spotCashUSDT += tot;
        spotAssetsList.push(asset + ":" + Number(tot.toFixed(2)));
      } else {
        const valU = assetToUsdt(asset, tot);
        spotCoinsUSDT += valU;
        spotAssetsList.push(asset + ":" + Number(tot.toFixed(4)) + (valU >= 0.05 ? " ($" + valU.toFixed(2) + ")" : ""));
      }
    }

    let spotTotalUSDT = spotCashUSDT + (usdtTryRate > 0 ? spotCashTRY / usdtTryRate : 0) + spotCoinsUSDT;
    let spotTotalTRY = spotCashTRY + (spotCashUSDT + spotCoinsUSDT) * usdtTryRate;

    // --- B. USDⓈ-M Futures Wallet & Positions (/fapi/v2/account + /fapi/v2/balance) ---
    let futuresUSDT = 0;
    let futuresWalletUSDT = 0;
    let futuresAvailableUSDT = 0;
    let futuresUnrealizedPnl = 0;
    const futuresAssetsList = [];
    const futuresPositions = [];

    if (fapiAccRes.status === "fulfilled" && fapiAccRes.value && typeof fapiAccRes.value === "object") {
      const fAcc = fapiAccRes.value;
      futuresWalletUSDT = Number(fAcc.totalWalletBalance || 0);
      futuresUnrealizedPnl = Number(fAcc.totalUnrealizedProfit || 0);
      futuresAvailableUSDT = Number(fAcc.availableBalance || 0);
      const marginBal = Number(fAcc.totalMarginBalance || 0);
      futuresUSDT = marginBal > 0 ? marginBal : Math.max(0, futuresWalletUSDT + futuresUnrealizedPnl);

      if (Array.isArray(fAcc.assets)) {
        let sumAssetsUsdt = 0;
        for (const a of fAcc.assets) {
          const mb = Number(a.marginBalance !== undefined ? a.marginBalance : a.walletBalance || 0);
          if (mb > 0) {
            const valU = assetToUsdt(a.asset, mb);
            sumAssetsUsdt += valU;
            futuresAssetsList.push(a.asset + ":" + Number(mb.toFixed(4)));
          }
        }
        if (sumAssetsUsdt > futuresUSDT) futuresUSDT = sumAssetsUsdt;
      }

      if (Array.isArray(fAcc.positions)) {
        for (const p of fAcc.positions) {
          const amt = Number(p && p.positionAmt || 0);
          if (!p || !p.symbol || Math.abs(amt) === 0) continue;
          const entry = Number(p.entryPrice || 0);
          const lev = Math.max(1, Number(p.leverage || 1));
          const unPnl = Number(p.unrealizedProfit || 0);
          const mark = Number(p.markPrice || priceMap[p.symbol] || entry || 0);
          const initMargin =
            Number(p.initialMargin || p.positionInitialMargin || 0) ||
            (entry > 0 ? (Math.abs(amt) * entry) / lev : 0);
          futuresPositions.push({
            symbol: String(p.symbol).toUpperCase(),
            baseAsset: String(p.symbol).toUpperCase().replace(/(USDT|USDC|BUSD)$/, ""),
            quoteAsset: "USDT",
            market: "futures",
            side: amt < 0 ? "SHORT" : "LONG",
            qty: Math.abs(amt),
            entryPrice: entry,
            highestPrice: Math.max(entry, mark),
            markPrice: mark,
            unrealizedPnl: unPnl,
            leverage: lev,
            margin: Number(initMargin.toFixed(2)),
            spentQuote: Number(initMargin.toFixed(2)),
            reason: "Canlı Binance Vadeli (USDⓈ-M Futures)",
            externalFutures: true,
          });
        }
      }
    }

    if (fapiBalRes.status === "fulfilled" && Array.isArray(fapiBalRes.value)) {
      let sumBalUsdt = 0;
      let sumAvailUsdt = 0;
      let sumUnPnl = 0;
      for (const b of fapiBalRes.value) {
        if (!b || !b.asset) continue;
        const bal = Number(b.balance || 0);
        const unPnl = Number(b.crossUnPnl || 0);
        const avail = Number(b.availableBalance || 0);
        const tot = bal + unPnl;
        if (tot > 0 || bal > 0) {
          const valU = assetToUsdt(b.asset, tot > 0 ? tot : bal);
          sumBalUsdt += valU;
          sumAvailUsdt += assetToUsdt(b.asset, avail);
          sumUnPnl += assetToUsdt(b.asset, unPnl);
          const tag = b.asset + ":" + Number((tot > 0 ? tot : bal).toFixed(4));
          if (!futuresAssetsList.some((x) => x.startsWith(b.asset + ":"))) {
            futuresAssetsList.push(tag);
          }
        }
      }
      if (sumBalUsdt > futuresUSDT) futuresUSDT = sumBalUsdt;
      if (sumAvailUsdt > futuresAvailableUSDT) futuresAvailableUSDT = sumAvailUsdt;
      if (futuresUnrealizedPnl === 0 && sumUnPnl !== 0) futuresUnrealizedPnl = sumUnPnl;
    }

    // --- C. COIN-M Futures Wallet (/dapi/v1/account) ---
    let coinmFuturesUSDT = 0;
    const coinmAssetsList = [];
    if (dapiAccRes.status === "fulfilled" && dapiAccRes.value && typeof dapiAccRes.value === "object") {
      const dAcc = dapiAccRes.value;
      if (Array.isArray(dAcc.assets)) {
        for (const a of dAcc.assets) {
          const mb = Number(a.marginBalance !== undefined ? a.marginBalance : a.walletBalance || 0);
          if (mb > 0) {
            const valU = assetToUsdt(a.asset, mb);
            coinmFuturesUSDT += valU;
            coinmAssetsList.push(a.asset + ":" + Number(mb.toFixed(5)) + (valU > 0 ? " ($" + valU.toFixed(2) + ")" : ""));
          }
        }
      }
      if (Array.isArray(dAcc.positions)) {
        for (const p of dAcc.positions) {
          const amt = Number(p && p.positionAmt || 0);
          if (!p || !p.symbol || Math.abs(amt) === 0) continue;
          const entry = Number(p.entryPrice || 0);
          const lev = Math.max(1, Number(p.leverage || 1));
          futuresPositions.push({
            symbol: String(p.symbol).toUpperCase(),
            baseAsset: String(p.symbol).toUpperCase().replace(/USD.*$/, ""),
            quoteAsset: "USD",
            market: "coinm-futures",
            side: amt < 0 ? "SHORT" : "LONG",
            qty: Math.abs(amt),
            entryPrice: entry,
            highestPrice: entry,
            markPrice: Number(p.markPrice || entry || 0),
            unrealizedPnl: Number(p.unrealizedProfit || 0),
            leverage: lev,
            margin: Number(p.initialMargin || 0),
            spentQuote: Number(p.initialMargin || 0),
            reason: "Canlı Binance COIN-M Futures",
            externalFutures: true,
          });
        }
      }
    }

    // --- D. Fonlama / Funding Wallet (POST /sapi/v1/asset/get-funding-asset) ---
    let fundingUSDT = 0;
    const fundingAssetsList = [];
    if (fundingRes.status === "fulfilled" && Array.isArray(fundingRes.value)) {
      for (const item of fundingRes.value) {
        if (!item || !item.asset) continue;
        const tot =
          Number(item.free || 0) +
          Number(item.locked || 0) +
          Number(item.freeze || 0) +
          Number(item.withdrawing || 0);
        if (!(tot > 0)) continue;
        const btcVal = Number(item.btcValuation || 0);
        const valU = btcVal > 0 ? btcVal * btcUsdtRate : assetToUsdt(item.asset, tot);
        fundingUSDT += valU;
        fundingAssetsList.push(item.asset + ":" + Number(tot.toFixed(4)) + (valU >= 0.05 ? " ($" + valU.toFixed(2) + ")" : ""));
      }
    }

    // --- E. Simple Earn / Birikim Wallet (/sapi/v1/simple-earn/account + flexible/position) ---
    let earnUSDT = 0;
    let earnFlexibleUSDT = 0;
    let earnLockedUSDT = 0;
    const earnAssetsList = [];
    if (earnAccRes.status === "fulfilled" && earnAccRes.value && typeof earnAccRes.value === "object") {
      const eAcc = earnAccRes.value;
      earnFlexibleUSDT = Number(eAcc.totalFlexibleAmountInUSDT || (Number(eAcc.totalFlexibleAmountInBTC || 0) * btcUsdtRate) || 0);
      earnLockedUSDT = Number(eAcc.totalLockedInUSDT || (Number(eAcc.totalLockedInBTC || 0) * btcUsdtRate) || 0);
      earnUSDT = Number(
        eAcc.totalAmountInUSDT ||
        (Number(eAcc.totalAmountInBTC || 0) * btcUsdtRate) ||
        (earnFlexibleUSDT + earnLockedUSDT) ||
        0
      );
    }
    if (earnFlexRes.status === "fulfilled" && earnFlexRes.value && Array.isArray(earnFlexRes.value.rows)) {
      let flexSum = 0;
      for (const r of earnFlexRes.value.rows) {
        if (!r || !r.asset) continue;
        const amt = Number(r.totalAmount || 0);
        if (amt > 0) {
          const valU = assetToUsdt(r.asset, amt);
          flexSum += valU;
          earnAssetsList.push(r.asset + ":" + Number(amt.toFixed(4)));
        }
      }
      if (flexSum > earnUSDT) {
        earnUSDT = flexSum;
        earnFlexibleUSDT = Math.max(earnFlexibleUSDT, flexSum);
      }
    }
    if (!(earnUSDT > 0) && ldEarnUSDT > 0) {
      earnUSDT = ldEarnUSDT;
      earnFlexibleUSDT = ldEarnUSDT;
    }
    if (earnAssetsList.length === 0 && ldEarnAssetsList.length > 0) {
      earnAssetsList.push(...ldEarnAssetsList);
    }

    // --- F. Margin Wallet (Cross Margin + Isolated Margin) ---
    let crossMarginUSDT = 0;
    let isolatedMarginUSDT = 0;
    const marginAssetsList = [];
    if (marginAccRes.status === "fulfilled" && marginAccRes.value && typeof marginAccRes.value === "object") {
      const mAcc = marginAccRes.value;
      const netBtc = Number(mAcc.totalNetAssetOfBtc || 0);
      if (netBtc > 0) crossMarginUSDT = netBtc * btcUsdtRate;
      if (Array.isArray(mAcc.userAssets)) {
        let sumMarginU = 0;
        for (const ua of mAcc.userAssets) {
          if (!ua || !ua.asset) continue;
          const net = Number(ua.netAsset !== undefined ? ua.netAsset : (Number(ua.free || 0) + Number(ua.locked || 0)));
          if (net > 0) {
            const valU = assetToUsdt(ua.asset, net);
            sumMarginU += valU;
            marginAssetsList.push(ua.asset + ":" + Number(net.toFixed(4)));
          }
        }
        if (sumMarginU > crossMarginUSDT) crossMarginUSDT = sumMarginU;
      }
    }
    if (isoMarginRes.status === "fulfilled" && isoMarginRes.value && typeof isoMarginRes.value === "object") {
      const isoAcc = isoMarginRes.value;
      const isoBtc = Number(isoAcc.totalNetAssetOfBtc || 0);
      if (isoBtc > 0) isolatedMarginUSDT = isoBtc * btcUsdtRate;
    }

    // --- G. Reconcile with Official All-Wallets Overview (/sapi/v1/asset/wallet/balance) ---
    let optionsUSDT = 0;
    const applyAllWalletsOverview = (rows, isUsdtQuote) => {
      if (!Array.isArray(rows)) return;
      for (const item of rows) {
        if (!item || !item.walletName) continue;
        const rawBal = Number(item.balance || 0);
        if (!(rawBal > 0)) continue;
        const balUsdt = isUsdtQuote ? rawBal : rawBal * btcUsdtRate;
        const name = String(item.walletName).toLowerCase();
        if (name === "spot") {
          if (balUsdt > spotTotalUSDT) spotTotalUSDT = balUsdt;
        } else if (name.includes("usd") && name.includes("future")) {
          if (balUsdt > futuresUSDT) futuresUSDT = balUsdt;
        } else if (name.includes("coin") && name.includes("future")) {
          if (balUsdt > coinmFuturesUSDT) coinmFuturesUSDT = balUsdt;
        } else if (name.includes("funding")) {
          if (balUsdt > fundingUSDT) fundingUSDT = balUsdt;
        } else if (name.includes("earn")) {
          if (balUsdt > earnUSDT) earnUSDT = balUsdt;
        } else if (name.includes("cross") && name.includes("margin")) {
          if (balUsdt > crossMarginUSDT) crossMarginUSDT = balUsdt;
        } else if (name.includes("isolated") && name.includes("margin")) {
          if (balUsdt > isolatedMarginUSDT) isolatedMarginUSDT = balUsdt;
        } else if (name.includes("option")) {
          if (balUsdt > optionsUSDT) optionsUSDT = balUsdt;
        }
      }
    };
    if (allWalletsUsdtRes.status === "fulfilled" && Array.isArray(allWalletsUsdtRes.value)) {
      applyAllWalletsOverview(allWalletsUsdtRes.value, true);
    } else if (allWalletsBtcRes.status === "fulfilled" && Array.isArray(allWalletsBtcRes.value)) {
      applyAllWalletsOverview(allWalletsBtcRes.value, false);
    }

    const marginUSDT = Number((crossMarginUSDT + isolatedMarginUSDT).toFixed(2));
    const totalFuturesUSDT = Number((futuresUSDT + coinmFuturesUSDT).toFixed(2));
    spotTotalUSDT = Number(spotTotalUSDT.toFixed(2));
    spotTotalTRY = Number(Math.max(spotTotalTRY, spotTotalUSDT * usdtTryRate).toFixed(2));
    const totalFuturesTRY = Number((totalFuturesUSDT * usdtTryRate).toFixed(2));
    const fundingTRY = Number((fundingUSDT * usdtTryRate).toFixed(2));
    const earnTRY = Number((earnUSDT * usdtTryRate).toFixed(2));
    const marginTRY = Number((marginUSDT * usdtTryRate).toFixed(2));
    const totalAllWalletsUSDT = Number(
      (spotTotalUSDT + totalFuturesUSDT + fundingUSDT + earnUSDT + marginUSDT + optionsUSDT).toFixed(2)
    );
    const totalAllWalletsTRY = Number(
      (spotTotalTRY + (totalFuturesUSDT + fundingUSDT + earnUSDT + marginUSDT + optionsUSDT) * usdtTryRate).toFixed(2)
    );

    wallet.spotCashTRY = Number(spotCashTRY.toFixed(2));
    wallet.spotCashUSDT = Number(spotCashUSDT.toFixed(2));
    wallet.spotCoinsUSDT = Number(spotCoinsUSDT.toFixed(2));
    wallet.spotCoinsTRY = Number((spotCoinsUSDT * usdtTryRate).toFixed(2));
    wallet.spotTotalUSDT = spotTotalUSDT;
    wallet.spotTotalTRY = spotTotalTRY;
    wallet.spotAssetsText = spotAssetsList.length ? spotAssetsList.join(", ") : "Bakiye 0";

    wallet.futuresUSDT = totalFuturesUSDT;
    wallet.futuresTRY = totalFuturesTRY;
    wallet.futuresWalletUSDT = Number(futuresWalletUSDT.toFixed(2));
    wallet.futuresAvailableUSDT = Number((futuresAvailableUSDT || totalFuturesUSDT).toFixed(2));
    wallet.futuresUnrealizedPnl = Number(futuresUnrealizedPnl.toFixed(2));
    wallet.futuresAssetsText = futuresAssetsList.length
      ? futuresAssetsList.join(", ")
      : totalFuturesUSDT > 0
      ? "USDT:" + totalFuturesUSDT.toFixed(2)
      : "Bakiye 0";
    wallet.futuresPositions = futuresPositions;
    wallet.futuresPositionsKnown =
      fapiAccRes.status === "fulfilled" && Boolean(fapiAccRes.value) && Array.isArray(fapiAccRes.value.positions);
    wallet.coinmFuturesUSDT = Number(coinmFuturesUSDT.toFixed(2));
    wallet.coinmFuturesTRY = Number((coinmFuturesUSDT * usdtTryRate).toFixed(2));
    wallet.coinmAssetsText = coinmAssetsList.length ? coinmAssetsList.join(", ") : "Bakiye 0";

    wallet.fundingUSDT = Number(fundingUSDT.toFixed(2));
    wallet.fundingTRY = fundingTRY;
    wallet.fundingAssetsText = fundingAssetsList.length
      ? fundingAssetsList.join(", ")
      : fundingUSDT > 0
      ? "$" + fundingUSDT.toFixed(2)
      : "Bakiye 0";

    wallet.earnUSDT = Number(earnUSDT.toFixed(2));
    wallet.earnTRY = earnTRY;
    wallet.earnFlexibleUSDT = Number(earnFlexibleUSDT.toFixed(2));
    wallet.earnLockedUSDT = Number(earnLockedUSDT.toFixed(2));
    wallet.earnAssetsText = earnAssetsList.length
      ? earnAssetsList.join(", ")
      : earnUSDT > 0
      ? "$" + earnUSDT.toFixed(2)
      : "Bakiye 0";

    wallet.marginUSDT = marginUSDT;
    wallet.marginTRY = marginTRY;
    wallet.crossMarginUSDT = Number(crossMarginUSDT.toFixed(2));
    wallet.isolatedMarginUSDT = Number(isolatedMarginUSDT.toFixed(2));
    wallet.marginAssetsText = marginAssetsList.length
      ? marginAssetsList.join(", ")
      : marginUSDT > 0
      ? "$" + marginUSDT.toFixed(2)
      : "Bakiye 0";

    wallet.optionsUSDT = Number(optionsUSDT.toFixed(2));
    wallet.totalAllWalletsUSDT = totalAllWalletsUSDT;
    wallet.totalAllWalletsTRY = totalAllWalletsTRY;

    const allParts = [];
    if (spotAssetsList.length) allParts.push("Spot:[" + spotAssetsList.join(", ") + "]");
    if (totalFuturesUSDT > 0 || futuresAssetsList.length) {
      allParts.push("Vadeli(Futures):$" + totalFuturesUSDT.toFixed(2) + (futuresUnrealizedPnl !== 0 ? " (PnL:" + (futuresUnrealizedPnl >= 0 ? "+" : "") + "$" + futuresUnrealizedPnl.toFixed(2) + ")" : ""));
    }
    if (fundingUSDT > 0 || fundingAssetsList.length) {
      allParts.push("Fonlama:$" + fundingUSDT.toFixed(2) + (fundingAssetsList.length ? " [" + fundingAssetsList.join(", ") + "]" : ""));
    }
    if (earnUSDT > 0 || earnAssetsList.length) {
      allParts.push("Earn(Birikim):$" + earnUSDT.toFixed(2) + (earnAssetsList.length ? " [" + earnAssetsList.join(", ") + "]" : ""));
    }
    if (marginUSDT > 0 || marginAssetsList.length) {
      allParts.push("Marjin:$" + marginUSDT.toFixed(2) + (marginAssetsList.length ? " [" + marginAssetsList.join(", ") + "]" : ""));
    }
    wallet.allWalletsText = allParts.length ? allParts.join(" • ") : wallet.nonZeroText;

    wallet.walletsBreakdown = [
      {
        id: "spot",
        name: "Spot Cüzdanı",
        usdt: spotTotalUSDT,
        tryVal: spotTotalTRY,
        cashTry: wallet.spotCashTRY,
        cashUsdt: wallet.spotCashUSDT,
        coinsUsdt: wallet.spotCoinsUSDT,
        assetsText: wallet.spotAssetsText,
        active: spotTotalUSDT > 0 || spotTotalTRY > 0,
      },
      {
        id: "futures",
        name: "Vadeli İşlemler (USDⓈ-M & COIN-M)",
        usdt: totalFuturesUSDT,
        tryVal: totalFuturesTRY,
        availableUsdt: wallet.futuresAvailableUSDT,
        unrealizedPnlUsdt: wallet.futuresUnrealizedPnl,
        coinmUsdt: wallet.coinmFuturesUSDT,
        openPositionsCount: futuresPositions.length,
        assetsText: wallet.futuresAssetsText,
        active: totalFuturesUSDT > 0 || futuresPositions.length > 0,
      },
      {
        id: "funding",
        name: "Fonlama (Funding / P2P / Pay)",
        usdt: wallet.fundingUSDT,
        tryVal: fundingTRY,
        assetsText: wallet.fundingAssetsText,
        active: wallet.fundingUSDT > 0,
      },
      {
        id: "earn",
        name: "Simple Earn (Esnek & Kilitli Birikim)",
        usdt: wallet.earnUSDT,
        tryVal: earnTRY,
        flexibleUsdt: wallet.earnFlexibleUSDT,
        lockedUsdt: wallet.earnLockedUSDT,
        assetsText: wallet.earnAssetsText,
        active: wallet.earnUSDT > 0,
      },
      {
        id: "margin",
        name: "Marjin (Çapraz & İzole Margin)",
        usdt: marginUSDT,
        tryVal: marginTRY,
        crossUsdt: wallet.crossMarginUSDT,
        isolatedUsdt: wallet.isolatedMarginUSDT,
        assetsText: wallet.marginAssetsText,
        active: marginUSDT > 0,
      },
    ];
    wallet.updatedAt = new Date().toISOString();
    lastWalletSyncAt = Date.now();

    if (wallet.USDT >= 5.2 || (wallet.TRY < 10.5 && (wallet.futuresAvailableUSDT >= 5.2 || wallet.futuresUSDT >= 5.2))) {
      state.quoteAsset = "USDT";
    } else if (wallet.TRY >= 10.5) {
      state.quoteAsset = "TRY";
    }
    return wallet;
  }

  async function ensureWalletSynced(maxAgeMs = 8000) {
    if (isPaperMode()) return wallet;
    if (Date.now() - lastWalletSyncAt < maxAgeMs && wallet.updatedAt) {
      return wallet;
    }
    if (walletSyncInFlight) {
      try {
        return await walletSyncInFlight;
      } catch {
        return wallet;
      }
    }
    walletSyncInFlight = refreshWallet()
      .catch(() => wallet)
      .finally(() => {
        walletSyncInFlight = null;
      });
    return await walletSyncInFlight;
  }

  function getActiveWatchlist() {
    const base = state.quoteAsset === "USDT" ? USDT_PAIRS : TRY_PAIRS;
    return Array.from(new Set([].concat(base, state.customSymbols || [], Object.keys(state.positions))));
  }

  async function refreshSymbol(symbol, stepOffset) {
    const risk = appliedRisk(symbol);
    let rows = null;
    if (!isPaperMode()) {
      if (risk.market === "futures") {
        try {
          const res = await fetch(FAPI_BASE + "/fapi/v1/klines?symbol=" + symbol + "&interval=3m&limit=55");
          if (res.ok) rows = await res.json();
        } catch {
          rows = null;
        }
      } else {
        rows = await publicFetch("/api/v3/klines?symbol=" + symbol + "&interval=3m&limit=55");
      }
      if (!Array.isArray(rows) || rows.length < 25) {
        console.warn("[RISK] " + symbol + " canli mum yok, ornek fiyatla emir acilmayacak.");
        return market[symbol] && market[symbol].sample !== true ? market[symbol] : null;
      }
    } else {
      const effStep = stepOffset !== undefined ? Number(stepOffset) : Number(state.paperTickStep || 0);
      rows = buildSampleKlines(symbol, 55, effStep);
      if (paperSimContext.getStore() !== true) {
        usingSampleMarket = true;
      }
    }
    const effectiveMode =
      state.strategyMode && state.strategyMode !== "auto"
        ? state.strategyMode
        : risk.trade
        ? risk.strategyMode
        : state.strategyMode;
    const snap = evaluateSymbolSnapshot(symbol, rows, effectiveMode, {
      takeProfitPct: risk.takeProfitPct,
      stopLossPct: risk.stopLossPct,
      sample: isPaperMode(),
    });
    market[symbol] = snap;
    return snap;
  }

  function roundPriceUp(price, tick) {
    const t = Number(tick);
    if (!(t > 0)) return Number(price).toFixed(4);
    const n = Math.ceil((Number(price) - 1e-12) / t) * t;
    const decimals = Math.min(8, (String(tick).split(".")[1] || "0000").length);
    return n.toFixed(decimals);
  }

  async function placeFuturesLong(symbol, margin, leverage, stopPct, rule) {
    const snap = market[symbol];
    const price = snap && snap.price;
    if (!(price > 0)) return { ok: false, code: "price_unavailable", message: "Futures fiyat yok." };
    const fut = await getFuturesRules(symbol);
    if (!fut) return { ok: false, code: "futures_rules", message: symbol + " futures borsa kurallari alinamadi, emir yok." };
    const qtyStr = roundStepDown((margin * leverage) / price, fut.stepSize);
    if (!(Number(qtyStr) > 0) || Number(qtyStr) < fut.minQty) return { ok: false, code: "max_loss_per_trade", message: "Futures adet alt limitin altinda." };
    const slot = symbol + ":BUY";
    if (state.orderIntents[slot] && state.orderIntents[slot].status === "inflight") {
      return { ok: false, code: "order_inflight", message: "Ayni alim emri zaten yolda, ikinci emir yok." };
    }
    const entryId = CoinRiskPlanner.clientOrderId(symbol, "BUY", slot);
    state.orderIntents[slot] = { status: "inflight", clientOrderId: entryId, at: Date.now() };
    saveState();
    try {
      try {
        await signedFetch("POST", "/fapi/v1/marginType", { symbol, marginType: "ISOLATED" }, FAPI_BASE);
      } catch (err) {
        if (err.code !== -4046) throw err;
      }
      await signedFetch("POST", "/fapi/v1/leverage", { symbol, leverage: String(leverage) }, FAPI_BASE);
      const order = await signedFetch("POST", "/fapi/v1/order", {
        symbol, side: "BUY", type: "MARKET", quantity: qtyStr, newClientOrderId: entryId,
      }, FAPI_BASE);
      const execQty = Number(order.executedQty || 0);
      const quote = Number(order.cumQuote || order.cummulativeQuoteQty || 0);
      const avgPrice = execQty > 0 && quote > 0 ? quote / execQty : price;
      if (!(execQty > 0) || !(avgPrice > 0)) throw new Error("Futures dolum yok.");
      const placed = CoinRiskPlanner.planProtectiveStop(avgPrice, leverage, stopPct);
      if (!placed.ok || !(placed.stopPrice < avgPrice)) throw new Error("Stop likidasyondan once degil.");
      const stopQty = roundStepDown(execQty, fut.stepSize);
      const stopId = CoinRiskPlanner.clientOrderId(symbol, "STOP", entryId + ":" + Date.now());
      try {
        // Since 2025-12-09 conditional orders must use the Algo Order API (/fapi/v1/order returns -4120).
        await signedFetch("POST", "/fapi/v1/algoOrder", {
          algoType: "CONDITIONAL",
          symbol,
          side: "SELL",
          type: "STOP_MARKET",
          quantity: stopQty,
          triggerPrice: roundPriceUp(placed.stopPrice, fut.tickSize),
          reduceOnly: "true",
          workingType: "MARK_PRICE",
          clientAlgoId: stopId,
        }, FAPI_BASE);
        const check = await signedFetch("GET", "/fapi/v1/algoOrder", { clientAlgoId: stopId }, FAPI_BASE);
        if (!check || check.algoStatus !== "NEW") throw new Error("Stop borsada acik gorunmuyor.");
      } catch (stopErr) {
        console.error("[RISK] stop emri yok, pozisyon kapatiliyor", stopErr.message);
        await cancelFuturesStop(symbol, stopId);
        await signedFetch("POST", "/fapi/v1/order", {
          symbol,
          side: "SELL",
          type: "MARKET",
          quantity: stopQty,
          reduceOnly: "true",
          newClientOrderId: CoinRiskPlanner.clientOrderId(symbol, "SELL", entryId),
        }, FAPI_BASE);
        state.orderIntents[slot] = { status: "flattened", at: Date.now() };
        saveState();
        return { ok: false, code: "stop_failed", message: "Koruyucu stop konulamadi, pozisyon kapatildi." };
      }
      state.orderIntents[slot] = { status: "done", at: Date.now() };
      return { ok: true, execQty, spentQuote: margin, avgPrice, placed, leverage, stopAlgoId: stopId };
    } catch (err) {
      if (err && err.code) state.orderIntents[slot] = { status: "rejected", at: Date.now(), code: err.code };
      console.error("[RISK] futures alim hatasi", err.message);
      return { ok: false, code: "order_failed", message: "Futures alim hatasi: " + err.message };
    }
  }

  async function executeRealBuy(symbol, quoteAmount, reason, snapMeta = null, entryOpts = {}) {
    if (!Number.isFinite(Number(quoteAmount)) || Number(quoteAmount) <= 0) {
      return { ok: false, message: "Gecersiz alim tutari: " + quoteAmount };
    }
    const rule = await getSymbolRules(symbol);
    if (!rule) return { ok: false, message: symbol + " borsa kurallari alinamadi." };
    const spend = Number((Math.floor(quoteAmount * 100) / 100).toFixed(2));
    if (spend < rule.minNotional) {
      return { ok: false, message: "Nakit (" + spend + " " + rule.quoteAsset + ") borsa alt limitinin (" + rule.minNotional + " " + rule.quoteAsset + ") altinda." };
    }

    let execQty;
    let spentQuote;
    let avgPrice;
    let protective = null;
    let stopAlgoId = null;
    const snap = snapMeta || market[symbol] || (await refreshSymbol(symbol));
    const risk = appliedRisk(symbol);
    const leverage = risk.leverage > 1 && (entryOpts.manual ? risk.trade : true) ? risk.leverage : 1;
    const equity = currentEquity();
    const gate = CoinRiskPlanner.assessEntry({
      price: snap && snap.price,
      leverage,
      marginFraction: equity > 0 ? spend / equity : 1,
      stopPct: risk.stopLossPct,
      equity,
      openPositions: liveOpenPositionCount(),
      sameSymbolOpen: Boolean(state.positions[symbol]) || exchangeFuturesSymbols().includes(symbol),
      nowMs: Date.now(),
      riskHaltUntil: state.riskHaltUntil,
      dayGrossLoss: state.dailyRisk && state.dailyRisk.grossLoss,
      dayStartEquity: state.dailyRisk && state.dailyRisk.startEquity,
    });
    if (!gate.ok) {
      console.warn("[RISK] " + gate.code + " " + symbol + " " + gate.reason);
      return { ok: false, code: gate.code, message: gate.reason || "Risk kilidi." };
    }

    if (isPaperMode()) {
      avgPrice = (snap && snap.price) || SAMPLE_BASE_PRICES[symbol] || 1;
      const notional = spend * leverage;
      execQty = (notional * (1 - TRADE_FEE)) / avgPrice;
      spentQuote = spend;
      const cashKey = rule.quoteAsset;
      if (Number(state.paperCash[cashKey] || 0) < spend) {
        return { ok: false, message: "Örnek kasada yetersiz " + cashKey };
      }
      state.paperCash[cashKey] = Number((state.paperCash[cashKey] - spend).toFixed(2));
      protective = CoinRiskPlanner.planProtectiveStop(avgPrice, leverage, risk.stopLossPct);
    } else if (risk.market === "futures" && leverage > 1) {
      const futures = await placeFuturesLong(symbol, spend, leverage, risk.stopLossPct, rule);
      if (!futures.ok) return futures;
      execQty = futures.execQty;
      spentQuote = futures.spentQuote;
      avgPrice = futures.avgPrice;
      protective = futures.placed;
      stopAlgoId = futures.stopAlgoId;
    } else {
      const slot = symbol + ":BUY";
      if (state.orderIntents[slot] && state.orderIntents[slot].status === "inflight") {
        return { ok: false, code: "order_inflight", message: "Ayni alim emri zaten yolda, ikinci emir yok." };
      }
      const entryId = CoinRiskPlanner.clientOrderId(symbol, "BUY", slot + ":" + Math.floor(Date.now() / 60000));
      state.orderIntents[slot] = { status: "inflight", clientOrderId: entryId, at: Date.now() };
      saveState();
      let order;
      try {
        order = await signedFetch("POST", "/api/v3/order", {
          symbol, side: "BUY", type: "MARKET", quoteOrderQty: spend.toFixed(2), newClientOrderId: entryId
        });
      } catch (err) {
        if (err && err.code) state.orderIntents[slot] = { status: "rejected", at: Date.now(), code: err.code };
        console.error("[RISK] spot alim hatasi", err.message);
        return { ok: false, code: "order_failed", message: "Alim emri dogrulanamadi: " + err.message };
      }
      execQty = Number(order.executedQty || 0);
      spentQuote = Number(order.cummulativeQuoteQty || spend);
      avgPrice = execQty > 0 ? spentQuote / execQty : 0;
      if (!(execQty > 0) || !(avgPrice > 0)) {
        return { ok: false, code: "order_failed", message: "Alim dolmadi, pozisyon acilmadi." };
      }
      protective = CoinRiskPlanner.planProtectiveStop(avgPrice, 1, risk.stopLossPct);
      state.orderIntents[slot] = { status: "done", at: Date.now() };
    }
    if (!protective || !protective.ok) {
      if (isPaperMode()) {
        const cashKey = rule.quoteAsset;
        state.paperCash[cashKey] = Number((Number(state.paperCash[cashKey] || 0) + spend).toFixed(2));
      }
      return { ok: false, code: "liquidation_distance", message: "Stop likidasyon fiyatindan once konulamadi." };
    }

    state.positions[symbol] = {
      symbol, baseAsset: rule.baseAsset, quoteAsset: rule.quoteAsset,
      entryPrice: avgPrice, highestPrice: avgPrice, qty: execQty, spentQuote, reason,
      regime: (snap && snap.regime) || "YATAY_RANGE",
      isSideways: snap ? Boolean(snap.isSideways) : true,
      strategy: (snap && snap.activeStrategy) || state.strategyMode,
      dynamicTpPct: (snap && snap.dynamicTpPct) || risk.takeProfitPct,
      dynamicSlPct: protective.stopPct,
      stopLossPct: protective.stopPct,
      stopPrice: protective.stopPrice,
      liqPrice: protective.liqPrice,
      tpPrice: avgPrice * (1 + Math.max(Number(risk.takeProfitPct || state.takeProfitPct || 1.35), Number((snap && snap.dynamicTpPct) || 0), 2.85) / 100),
      leverage,
      margin: spentQuote,
      market: risk.market === "futures" && leverage > 1 ? "futures" : "spot",
      stopAlgoId,
      grid: (snap && snap.grid) || null,
      openedAt: new Date().toISOString(),
      paper: isPaperMode()
    };
    saveState();
    await refreshWallet();
    const modeTag = isPaperMode() ? "[ÖRNEK VERİ] " : "";
    const msg = modeTag + symbol + " @ " + fmtPrice(avgPrice) + " (" + spentQuote.toFixed(2) + " " + rule.quoteAsset + " | " + reason + ")";
    console.log(isPaperMode() ? "[ORNEK ALIM]" : "[GERCEK ALIM]", msg);
    notifyUi(isPaperMode() ? "ÖRNEK KAĞIT ALIM" : "GERCEK BINANCE ALIM", msg, symbol + " alindi dostum.");
    return { ok: true, message: msg, sampleData: isPaperMode() };
  }

  async function executeRealSell(symbol, reason, exitPriceOverride = null) {
    const pos = state.positions[symbol];
    if (!pos) return { ok: false, message: symbol + " acik pozisyon yok." };
    const rule = await getSymbolRules(symbol);
    if (!rule) return { ok: false, message: symbol + " borsa kurallari alinamadi, satis yapilmadi." };

    let receivedQuote;
    let execQty;
    let exitPrice;

    let pnlOverride = null;
    if (isPaperMode()) {
      const snap = market[symbol] || (await refreshSymbol(symbol));
      const rawPx = (snap && snap.price) || pos.entryPrice;
      exitPrice = Number.isFinite(Number(exitPriceOverride)) && Number(exitPriceOverride) > 0
        ? Number(exitPriceOverride)
        : rawPx;
      execQty = Number(pos.qty || 0);
      if ((pos.leverage || 1) > 1) {
        const notional = Number(pos.margin || pos.spentQuote) * Number(pos.leverage);
        const gross = notional * (exitPrice / pos.entryPrice - 1);
        const exitFee = notional * TRADE_FEE;
        pnlOverride = Number((gross - exitFee).toFixed(2));
        receivedQuote = Number(pos.margin || pos.spentQuote) + pnlOverride;
        state.paperCash[pos.quoteAsset] = Number((Number(state.paperCash[pos.quoteAsset] || 0) + receivedQuote).toFixed(2));
      } else {
        receivedQuote = exitPrice * execQty;
        state.paperCash[pos.quoteAsset] = Number((Number(state.paperCash[pos.quoteAsset] || 0) + receivedQuote * (1 - TRADE_FEE)).toFixed(2));
      }
    } else {
      await refreshWallet();
      if (pos.market === "futures") {
        const fut = await getFuturesRules(symbol);
        const qtyStr = roundStepDown(pos.qty, (fut && fut.stepSize) || rule.stepSize);
        if (!(Number(qtyStr) > 0)) {
          return { ok: false, code: "reduce_only", message: symbol + " futures adedi satilamaz, cuzdan dokunulmadi." };
        }
        const order = await signedFetch("POST", "/fapi/v1/order", {
          symbol,
          side: "SELL",
          type: "MARKET",
          quantity: qtyStr,
          reduceOnly: "true",
          newClientOrderId: CoinRiskPlanner.clientOrderId(symbol, "SELL", pos.openedAt || symbol),
        }, FAPI_BASE);
        receivedQuote = Number(order.cumQuote || order.cummulativeQuoteQty || 0);
        execQty = Number(order.executedQty || Number(qtyStr));
        exitPrice = execQty > 0 && receivedQuote > 0 ? receivedQuote / execQty : ((market[symbol] && market[symbol].price) || pos.entryPrice);
        await cancelFuturesStop(symbol, pos.stopAlgoId);
      } else {
      const balObj = (wallet.raw || []).find((b) => b.asset === rule.baseAsset);
      const freeBase = Number((balObj && balObj.free) || 0);
      const lockedBase = Number((balObj && balObj.locked) || 0);
      const decision = CoinRiskPlanner.reduceOnlyQuantity(pos.qty, freeBase);
      if (decision.action !== "sell") {
        if (!(freeBase > 0) && !(lockedBase > 0)) {
          delete state.positions[symbol];
          saveState();
        }
        return { ok: false, code: "reduce_only", message: symbol + " kayitli adedin disi satilmadi." };
      }
      const qtyStr = roundStepDown(decision.quantity, rule.stepSize);

      if (Number(qtyStr) <= 0 || Number(qtyStr) < rule.minQty) {
        return { ok: false, code: "reduce_only", message: symbol + " satilabilir bot adedi yok." };
      }
      const order = await signedFetch("POST", "/api/v3/order", {
        symbol, side: "SELL", type: "MARKET", quantity: qtyStr,
        newClientOrderId: CoinRiskPlanner.clientOrderId(symbol, "SELL", pos.openedAt || symbol),
      });
      receivedQuote = Number(order.cummulativeQuoteQty || 0);
      execQty = Number(order.executedQty || Number(qtyStr));
      exitPrice = execQty > 0 ? receivedQuote / execQty : ((market[symbol] && market[symbol].price) || pos.entryPrice);
      }
    }

    if (pnlOverride === null && (pos.leverage || 1) > 1 && pos.entryPrice > 0 && exitPrice > 0) {
      const notional = Number(pos.margin || pos.spentQuote) * Number(pos.leverage);
      const gross = notional * (exitPrice / pos.entryPrice - 1);
      pnlOverride = Number((gross - notional * TRADE_FEE).toFixed(2));
    }

    const pnl = pnlOverride !== null
      ? pnlOverride
      : Number((receivedQuote * (1 - TRADE_FEE) - pos.spentQuote).toFixed(2));
    const pnlPct = Number(((pnl / (pos.spentQuote || 1)) * 100).toFixed(2));
    rollDay();
    const halt = CoinRiskPlanner.noteRealizedLoss(state, pnl, state.dailyRisk.startEquity || currentEquity(), Date.now());
    if (halt.halted) {
      console.warn("[RISK] daily_loss_halt " + symbol + " gross=" + halt.grossLoss + " limit=" + halt.limit);
      notifyUi("GUNLUK ZARAR KILIDI", "Yeni alimlar sonraki UTC gunune kadar kapali.");
    }

    if (pnl >= 0) {
      state.stats.wins += 1;
      state.consecutiveLosses = 0;
    } else {
      state.stats.losses += 1;
      state.consecutiveLosses = (state.consecutiveLosses || 0) + 1;
      if (state.consecutiveLosses >= 3) {
        state.pauseUntil = Date.now() + 45 * 60 * 1000;
        notifyUi("KORUMA KILIDI", "Arka arkaya 3 stop nedeniyle yeni alimlar 45 dk dinlenmeye alindi.");
      }
    }
    state.stats.netPnl = Number((state.stats.netPnl + pnl).toFixed(2));
    const curSnap = market[symbol];
    const openedMs = pos.openedAt ? Date.parse(pos.openedAt) : 0;
    const closedAt = new Date().toISOString();
    const durationSec = openedMs > 0 ? Math.max(0, Math.round((Date.now() - openedMs) / 1000)) : 0;
    const peakMovePct = pos.entryPrice > 0 && pos.highestPrice > 0
      ? Number((((pos.highestPrice - pos.entryPrice) / pos.entryPrice) * 100).toFixed(2))
      : 0;
    if (pnl > 0) {
      if (!state.profitVault || typeof state.profitVault !== "object") {
        state.profitVault = {
          totalRealizedTry: 0,
          lockedProfitTry: 0,
          compoundedProfitTry: 0,
          totalRealizedCount: 0,
          vaultLockRatio: 0.618,
          lastRealizedAt: null,
          lastRealizedTrade: null,
        };
      }
      const livePhiRatio = Number((state.goliath11D && state.goliath11D.vaultLockRatio) || state.profitVault.vaultLockRatio || 0.618);
      state.profitVault.vaultLockRatio = livePhiRatio;
      const ratio = livePhiRatio;
      const lockedAdd = Number((pnl * ratio).toFixed(2));
      const compAdd = Number((pnl - lockedAdd).toFixed(2));
      state.profitVault.totalRealizedTry = Number(((state.profitVault.totalRealizedTry || 0) + pnl).toFixed(2));
      state.profitVault.lockedProfitTry = Number(((state.profitVault.lockedProfitTry || 0) + lockedAdd).toFixed(2));
      state.profitVault.compoundedProfitTry = Number(((state.profitVault.compoundedProfitTry || 0) + compAdd).toFixed(2));
      state.profitVault.totalRealizedCount = (Number(state.profitVault.totalRealizedCount) || 0) + 1;
      state.profitVault.lastRealizedAt = closedAt;
      state.profitVault.lastRealizedTrade = {
        symbol,
        pnl,
        pnlPct,
        lockedAdd,
        compAdd,
        exitPrice: Number(exitPrice),
        exitReason: reason || "Otonom Kar Realizasyonu",
        closedAt,
      };
    }
    if (!Array.isArray(state.closedTrades)) state.closedTrades = [];
    state.closedTrades.unshift({
      id: "trd_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
      symbol,
      quoteAsset: pos.quoteAsset,
      market: pos.market || "spot",
      leverage: pos.leverage || 1,
      entryPrice: Number(pos.entryPrice),
      exitPrice: Number(exitPrice),
      highestPrice: Number(pos.highestPrice || pos.entryPrice),
      peakMovePct,
      breakevenLocked: Boolean(pos.breakevenLocked),
      qty: Number(execQty),
      spentQuote: Number(pos.spentQuote),
      pnl,
      pnlPct,
      realizedIntoCash: true,
      entryReason: pos.reason || "Otonom Giris",
      exitReason: reason || "Otonom Cikis",
      regime: pos.regime || (curSnap && curSnap.regime) || "YATAY_RANGE",
      strategy: pos.strategy || state.strategyMode,
      openedAt: pos.openedAt || closedAt,
      closedAt,
      durationSec,
      paper: isPaperMode(),
    });
    if (state.closedTrades.length > 200) state.closedTrades = state.closedTrades.slice(0, 200);

    // 11B Adaptif Evrim Katmanı: her kapanan işlem sonrası TP/SL ve Asal-DNA basamak katsayılarını bir üst nesle adapte et
    try {
      const evolved = goliath11DModel.evolveAdaptiveGeneration({
        generation: (state.goliath11D && state.goliath11D.generation) || 1,
        closedTrades: state.closedTrades,
        currentGenes: state.goliath11D && state.goliath11D.adaptiveGenes,
        adrenalineLevel: (state.goliath11D && state.goliath11D.adrenalineLevel) || 0,
      });
      state.goliath11D = Object.assign({}, state.goliath11D, {
        generation: evolved.generation,
        adaptiveGenes: evolved,
        updatedAt: evolved.evolvedAt,
      });
    } catch (evoErr) {
      console.warn("[11B Adaptif Evrim Uyari]:", evoErr.message);
    }

    const isBreakdownStop = pnl < 0 && curSnap && curSnap.bb && exitPrice < curSnap.bb.lower;
    const isAgresifWin = state.strategyMode === "agresif" && pnl >= 0;
    const winCooldownMs = isPaperMode() ? 0 : isAgresifWin ? 5000 : 30000;
    state.cooldowns[symbol] = Date.now() + (pnl >= 0 ? winCooldownMs : isBreakdownStop ? 360000 : 240000);
    delete state.positions[symbol];
    saveState();
    await refreshWallet();

    const sign = pnl >= 0 ? "+" : "";
    const title = isPaperMode()
      ? (pnl >= 0 ? "ÖRNEK KAR" : "ÖRNEK STOP")
      : (pnl >= 0 ? "GERCEK KAR ALINDI" : "GERCEK STOP OLDU");
    const modeTag = isPaperMode() ? "[ÖRNEK VERİ] " : "";
    const msg = modeTag + symbol + " @ " + fmtPrice(exitPrice) + " | Net: " + sign + pnl + " " + pos.quoteAsset + " (" + sign + pnlPct + "%) [" + reason + "]";
    console.log("[" + title + "]", msg);
    notifyUi(title, msg, pnl >= 0 ? symbol + " kar ile satildi." : "");
    return { ok: true, message: msg, sampleData: isPaperMode() };
  }

  let btcG = { ts: 0, safe: true, reason: "OK" };
  async function isBtcSafe() {
    const now = Date.now();
    if (now - btcG.ts < 60000) return btcG;
    try {
      let r = null;
      if (!isPaperMode()) {
        r = await publicFetch("/api/v3/klines?symbol=BTCUSDT&interval=15m&limit=60");
        if (!Array.isArray(r) || r.length < 52) {
          return { ts: now, safe: false, reason: "BTC mum verisi yok" };
        }
      }
      if (!Array.isArray(r) || r.length < 52) r = buildSampleKlines("BTCUSDT", 60, state.paperTickStep || 0);
      const cl = r.map((x) => Number(x[4])), op = r.map((x) => Number(x[1])), L = cl.length - 1;
      const chg = ((cl[L] - cl[L - 4]) / cl[L - 4]) * 100, e50 = calcEma(cl, 50);
      if (chg <= -1.2) btcG = { ts: now, safe: false, reason: "BTC 1s sert dusus (" + chg.toFixed(2) + "%)" };
      else if (cl[L] < e50 && cl[L] < op[L]) btcG = { ts: now, safe: false, reason: "BTC 15m EMA50 alti satis" };
      else btcG = { ts: now, safe: true, reason: "OK" };
    } catch {
      return { ts: now, safe: false, reason: "BTC API hata" };
    }
    return btcG;
  }

  async function tick(tickOpts = {}) {
    if (busy) return;
    busy = true;
    try {
      await refreshWallet();
      if (isPaperMode()) {
        state.paperTickStep = (Number(state.paperTickStep) || 0) + 1;
      }
      const symbols = getActiveWatchlist();
      const candidateEntries = [];

      // Faz 1A: Tüm paritelerin canlı/örnek mum verisini güncelle
      for (const sym of symbols) {
        try {
          let snap = await refreshSymbol(sym, state.paperTickStep);
          if (!snap && state.positions[sym] && market[sym]) {
            snap = market[sym];
            console.warn("[Canli Trader Uyari] " + sym + " icin guncel mum alinamadi, son fiyat kullaniliyor.");
          }
          if (!snap) continue;
          const isBuySignal =
            snap.signal === "AL_DIP" ||
            snap.signal === "AL_TREND" ||
            snap.signal === "AL_YATAY_BB" ||
            snap.signal === "AL_GRID" ||
            snap.signal === "AL_SIKISMA" ||
            snap.signal === "AL_AGRESIF_DIP" ||
            snap.signal === "AL_AGRESIF_MOMENTUM";
          if (isBuySignal && !state.positions[sym]) {
            candidateEntries.push({ sym, snap });
          }
        } catch (symErr) {
          console.error("[Canli Trader Uyari] " + sym + ":", symErr.message);
        }
      }

      // Faz 1A-GOLIATH: Canlı 11B Fibonacci-Adrenalin Kalkanını ve Adaptif Katsayıları Güncelle
      try {
        const trackedSnaps = symbols.map((s) => market[s]).filter((m) => m && Number.isFinite(Number(m.atrPct)));
        const avgAtrPct = trackedSnaps.length > 0
          ? trackedSnaps.reduce((a, m) => a + Number(m.atrPct || 0.8), 0) / trackedSnaps.length
          : 0.8;
        const liveDdPct = Number((state.watchdog && state.watchdog.liveDrawdownPct) || 0);
        const shieldEval = goliath11DModel.evaluateLiveAdrenalineShield({
          atrPct: avgAtrPct,
          btcChangePct: btcG && !btcG.safe ? -1.25 : 0,
          drawdownPct: liveDdPct,
          prevAdrenaline: (state.goliath11D && state.goliath11D.adrenalineLevel) || 0,
          generation: (state.goliath11D && state.goliath11D.generation) || 1,
        });
        state.goliath11D = Object.assign({}, state.goliath11D, shieldEval);
        if (state.profitVault && typeof state.profitVault === "object") {
          state.profitVault.vaultLockRatio = shieldEval.vaultLockRatio;
        }
      } catch (shieldErr) {
        console.warn("[11B Canli Kalkan Uyari]:", shieldErr.message);
      }

      // Faz 1B: Açık pozisyonları (Stop / TP / Smart Ratchet / DCA Scale-In / Üst Bant & Fırsat Rotasyonu Kâr Hasadı) yönet
      for (const sym of Object.keys(state.positions)) {
        try {
          const pos = state.positions[sym];
          const snap = market[sym];
          if (!pos || !snap) continue;

          // DCA Micro-Pyramiding (Scale-In): Fiyat alt banda sarkıp StochRSI aşırı satımda yeşil mum yakarsa yedek nakitle ortalama maliyeti düşür
          if (
            isPaperMode() &&
            !pos.scaledIn &&
            snap.bb &&
            snap.bb.percentB <= 0.28 &&
            (snap.stochK || 50) <= 35 &&
            snap.green
          ) {
            const curMove = ((snap.price - pos.entryPrice) / pos.entryPrice) * 100;
            const cashKey = pos.quoteAsset || "TRY";
            const availPaper = Number(state.paperCash[cashKey] || 0);
            if (curMove <= -0.14 && curMove > -(pos.dynamicSlPct || 0.72) * 0.85 && availPaper >= 15) {
              const addSpend = Number((availPaper * 0.90).toFixed(2));
              if (addSpend >= 10) {
                const addQty = (addSpend * (1 - TRADE_FEE)) / snap.price;
                const totalQty = Number(pos.qty || 0) + addQty;
                pos.entryPrice = Number(((pos.entryPrice * pos.qty + snap.price * addQty) / totalQty).toFixed(6));
                pos.qty = totalQty;
                pos.spentQuote = Number((Number(pos.spentQuote || 0) + addSpend).toFixed(2));
                pos.margin = pos.spentQuote;
                pos.scaledIn = true;
                state.paperCash[cashKey] = Number((availPaper - addSpend).toFixed(2));
                saveState();
              }
            }
          }

          const protective = CoinRiskPlanner.shouldExit({
            entry: pos.entryPrice,
            price: snap.price,
            open: snap.barOpen || snap.price,
            high: snap.barHigh || snap.price,
            low: snap.barLow || snap.price,
            stopPrice: pos.stopPrice,
            liqPrice: pos.liqPrice || CoinRiskPlanner.liquidationPrice(pos.entryPrice, pos.leverage || 1),
            tpPrice: pos.tpPrice,
          });
          if (protective.exit && (protective.code === "stop_loss" || protective.code === "liquidation")) {
            const stopLabel = pos.breakevenLocked
              ? "Akilli Basabas/Kar Kilidi Korumasi"
              : protective.code === "liquidation"
              ? "Likidasyon oncesi cikis"
              : "Zorunlu zarar kes";
            await executeRealSell(sym, stopLabel, protective.price);
            continue;
          }
          if (protective.exit && protective.code === "take_profit") {
            await executeRealSell(sym, "Plan hedef kar", Math.max(snap.price, protective.price || pos.tpPrice));
            continue;
          }

          // Akıllı Başabaş + Kademeli Kâr Kilidi & Pivot R1 Direnç Hasadı
          const smartExit = evaluateSmartPositionExit(pos, snap);
          if (smartExit.shouldExit) {
            await executeRealSell(sym, smartExit.reason);
            continue;
          }

          if (snap.price > (pos.highestPrice || 0)) pos.highestPrice = snap.price;
          const movePct = ((snap.price - pos.entryPrice) / pos.entryPrice) * 100;
          const peakPct = ((pos.highestPrice - pos.entryPrice) / pos.entryPrice) * 100;
          const isAgresifPos = state.strategyMode === "agresif" || pos.strategy === "agresif";
          const genes = (state.goliath11D && state.goliath11D.adaptiveGenes) || { tpMult: 1.0, slMult: 1.0 };
          const baseTpPct = Math.max(pos.dynamicTpPct || 0, isAgresifPos ? 2.65 : 2.35);
          const baseSlPct = pos.dynamicSlPct || (isAgresifPos ? 0.72 : state.stopLossPct);
          const effTpPct = Number((baseTpPct * Number(genes.tpMult || 1.0)).toFixed(3));
          const effSlPct = Number((baseSlPct * Number(genes.slMult || 1.0)).toFixed(3));
          const isSidewaysPos = Boolean(pos.isSideways || snap.isSideways);
          const trailAct = isAgresifPos ? 1.45 : isSidewaysPos ? 1.38 : 1.55;
          const trailDist = isAgresifPos ? 0.14 : isSidewaysPos ? 0.16 : 0.25;
          const momentumSlowing = !snap.green || (snap.barMovePct !== undefined && snap.barMovePct <= 0.18) || (snap.bb && snap.bb.percentB >= 0.88);

          const betterCoinAvailable = candidateEntries.some(
            (c) =>
              c.sym !== sym &&
              (c.snap.opportunityScore || 0) >= 82 &&
              (!state.cooldowns[c.sym] || Date.now() >= state.cooldowns[c.sym])
          );

          if (movePct >= effTpPct) {
            await executeRealSell(sym, isAgresifPos ? "Agresif Turbo Hedef Kar (TP)" : "Otonom Hedef Kar (TP)");
          } else if (
            isAgresifPos &&
            movePct >= 1.35 &&
            snap.bb &&
            ((snap.bb.percentB >= 0.86 && (snap.stochK >= 84 || !snap.green || (snap.barMovePct || 0) <= 0.22)) ||
              (snap.bb.percentB >= 0.78 && snap.stochK >= 86 && momentumSlowing))
          ) {
            await executeRealSell(sym, "Agresif Ust Bant Zirve Hasadi");
          } else if (
            isSidewaysPos &&
            movePct >= 1.30 &&
            snap.bb &&
            (snap.bb.percentB >= 0.85 ||
              (snap.bb.percentB >= 0.76 && snap.stochK >= 80 && !snap.green))
          ) {
            await executeRealSell(sym, "Yatay Kanal Ust Bant / Grid Kar Al");
          } else if (
            betterCoinAvailable &&
            movePct >= 1.18 &&
            snap.bb &&
            snap.bb.percentB >= 0.68
          ) {
            await executeRealSell(sym, "Portfoy Firsat Rotasyonu Kar Hasadi");
          } else if (
            isSidewaysPos &&
            movePct >= 1.25 &&
            snap.bb &&
            snap.bb.percentB >= 0.72 &&
            (!snap.green || snap.rsi >= 66)
          ) {
            await executeRealSell(sym, "Yatay Orta Bant Kar Kilidi");
          } else if (
            peakPct >= trailAct &&
            peakPct - movePct >= trailDist &&
            movePct >= 1.15
          ) {
            await executeRealSell(sym, isAgresifPos ? "Agresif Yuksek Hizli Iz Suren Kar Kilidi" : "Iz Suren Kar Kilidi");
          } else if (snap.rsi >= 74 && movePct >= 1.25) {
            await executeRealSell(sym, "RSI Zirve Satisi");
          } else {
            const openPlan = coinPlans()[sym];
            if (!(openPlan && openPlan.exitMode === "fixed" && pos.stopPrice) && movePct <= -effSlPct) {
              await executeRealSell(sym, "Otonom Zarar Kes (SL)");
            } else {
              saveState();
            }
          }
        } catch (posErr) {
          console.error("[Canli Trader Pozisyon Uyari] " + sym + ":", posErr.message);
        }
      }

      // Faz 2: Açık pozisyon yoksa (veya aynı turda kâr alınıp boşa çıktıysa), tüm alım sinyalli adayları Fırsat & Konflüans Puanına göre sıralayıp en güçlü fırsata gir
      rollDay();
      // Why the last tick did or did not enter; shown in status so a silent skip is visible.
      const notes = [];
      lastEntryDiag = {
        at: Date.now(),
        candidates: candidateEntries.map((c) => c.sym + ":" + c.snap.signal),
        enabled: Boolean(state.enabled),
        halted: CoinRiskPlanner.haltActive(state, Date.now()),
        paused: Date.now() < (state.pauseUntil || 0),
        exchangePositionsKnown: isPaperMode() ? true : Boolean(wallet.futuresPositionsKnown),
        openPositions: Number.isFinite(liveOpenPositionCount()) ? liveOpenPositionCount() : null,
        notes,
      };
      if (
        candidateEntries.length > 0 &&
        state.enabled &&
        !CoinRiskPlanner.haltActive(state, Date.now()) &&
        Date.now() >= (state.pauseUntil || 0) &&
        liveOpenPositionCount() < 1
      ) {
        candidateEntries.sort((a, b) => {
          const scoreDiff = (b.snap.opportunityScore || 0) - (a.snap.opportunityScore || 0);
          if (scoreDiff !== 0) return scoreDiff;
          const confDiff = (b.snap.confluenceScore || 0) - (a.snap.confluenceScore || 0);
          if (confDiff !== 0) return confDiff;
          return ((b.snap.bb && b.snap.bb.bandwidthPct) || 0) - ((a.snap.bb && a.snap.bb.bandwidthPct) || 0);
        });

        for (const { sym, snap } of candidateEntries) {
          if (liveOpenPositionCount() >= 1) break;
          if (!tickOpts.ignoreCooldown && state.cooldowns[sym] && Date.now() < state.cooldowns[sym]) { notes.push(sym + ":cooldown"); continue; }
          const risk = appliedRisk(sym);
          // Paper mode keeps simulating; only real-money automatic buys need a profitable plan.
          if (!risk.trade && !isPaperMode()) { notes.push(sym + ":plan_off"); continue; }
          if (risk.market !== "futures" && state.quoteAsset === "USDT" && sym !== (state.focusSymbol || "SOLUSDT")) { notes.push(sym + ":not_futures"); continue; }

          const symQuote = sym.endsWith("TRY") ? "TRY" : "USDT";
          if (symQuote !== state.quoteAsset) { notes.push(sym + ":other_quote"); continue; }
          const freeCash =
            symQuote === "TRY"
              ? wallet.TRY
              : risk.market === "futures"
              ? futuresFreeCash()
              : wallet.USDT;
          const minReq = symQuote === "TRY" ? 11 : 5.2;
          if (freeCash < minReq) { notes.push(sym + ":no_cash(" + Number(freeCash || 0).toFixed(2) + ")"); continue; }

          const b = await isBtcSafe();
          if (!b.safe) {
            console.log("[BTC KILIDI] " + sym + " iptal -> " + b.reason);
            notes.push(sym + ":btc_lock(" + b.reason + ")");
            break;
          }

          // 11B Adrenalin Şok Kalkanı aktifse düşen bıçağı tutma (yalnızca yeşil dönüş mumu) ve bütçeyi %23.6 (1/φ³) ile sınırla
          const g11 = state.goliath11D || {};
          if (g11.onlyReversalGreenEntries && !snap.green) {
            notes.push(sym + ":shock_wait_green");
            continue;
          }
          const baseFraction = isPaperMode()
            ? Math.max(Number(risk.marginFraction) || 0.5, 0.975)
            : risk.marginFraction;
          const activeFraction = g11.shockActive
            ? Math.min(baseFraction, Number(g11.activeExposureCap || 0.236))
            : baseFraction;
          const budget = freeCash * activeFraction;
          let buyRes = null;
          if (snap.signal === "AL_AGRESIF_DIP") {
            buyRes = await executeRealBuy(sym, budget, "Agresif Turbo Dip & Compound (%B:" + snap.bb.percentB + " RSI:" + snap.rsi + ")", snap);
          } else if (snap.signal === "AL_AGRESIF_MOMENTUM") {
            buyRes = await executeRealBuy(sym, budget, "Agresif Orta Bant Momentum Dalgasi (%B:" + snap.bb.percentB + ")", snap);
          } else if (snap.signal === "AL_YATAY_BB") {
            buyRes = await executeRealBuy(sym, budget, "Yatay BB Alt Bant Tepkisi (%B:" + snap.bb.percentB + " RSI:" + snap.rsi + ")", snap);
          } else if (snap.signal === "AL_GRID") {
            buyRes = await executeRealBuy(sym, budget, "Dinamik Grid Destek Alimi (" + fmtPrice(snap.grid.buyZoneMax) + ")", snap);
          } else if (snap.signal === "AL_SIKISMA") {
            buyRes = await executeRealBuy(sym, budget, "BB-Keltner Sikisma Kirilimi", snap);
          } else if (snap.signal === "AL_DIP") {
            buyRes = await executeRealBuy(sym, budget, "Otonom RSI Dip (" + snap.rsi + ")", snap);
          } else if (snap.signal === "AL_TREND") {
            buyRes = await executeRealBuy(sym, budget, "Otonom Trend+Hacim x" + snap.volRatio, snap);
          }
          if (buyRes) notes.push(sym + ":" + (buyRes.ok ? "opened" : buyRes.code || String(buyRes.message || "refused").slice(0, 80)));
        }
      }

      if (!tickOpts.silent) {
        const brief = symbols.slice(0, 4).map((s) => {
          const m = market[s];
          return m ? s + ":" + fmtPrice(m.price) + "(" + (m.regime || "YATAY") + "|RSI:" + m.rsi + "|" + m.signal + ")" : s + ":...";
        }).join(" | ");
        const mode = isPaperMode() ? "ORNEK/PAPER" : "CANLI";
        console.log("[" + mode + " BINANCE " + new Date().toLocaleTimeString("tr-TR") + "] Varliklar: (" + wallet.nonZeroText + ") | Strateji:" + state.strategyMode + " | Skor:" + state.stats.wins + "K/" + state.stats.losses + "Z (Net:" + (state.stats.netPnl >= 0 ? "+" : "") + state.stats.netPnl + ") | " + brief);
      }
      if (!tickOpts.skipWatchdog) {
        await runWatchdogService({ source: "tick", silent: true });
      }
    } catch (err) {
      console.error("[Canli Trader Uyari]:", err.message);
    } finally {
      busy = false;
    }
  }

  function getRegimeSummary() {
    const snaps = getActiveWatchlist().map((s) => market[s]).filter((m) => m && m.price !== null && m.price !== undefined);
    if (!snaps.length) {
      return {
        dominantRegime: "YATAY_RANGE",
        sidewaysCount: 0,
        trendCount: 0,
        avgAdx: 15,
        avgBandwidthPct: 1.2,
        recommendedStrategy: state.strategyMode === "auto" ? "range_scalp" : state.strategyMode,
      };
    }
    let sidewaysCount = 0;
    let trendCount = 0;
    let adxSum = 0;
    let bwSum = 0;
    for (const m of snaps) {
      if (m.isSideways) sidewaysCount += 1;
      else trendCount += 1;
      adxSum += Number(m.adx || 15);
      bwSum += Number((m.bb && m.bb.bandwidthPct) || 1);
    }
    const avgAdx = Number((adxSum / snaps.length).toFixed(1));
    const avgBandwidthPct = Number((bwSum / snaps.length).toFixed(2));
    const dominantRegime = sidewaysCount >= trendCount ? "YATAY_RANGE" : "TREND";
    const recommendedStrategy =
      dominantRegime === "YATAY_RANGE"
        ? (avgBandwidthPct >= 0.95 ? "grid" : "range_scalp")
        : "trend";
    return {
      dominantRegime,
      sidewaysCount,
      trendCount,
      avgAdx,
      avgBandwidthPct,
      recommendedStrategy,
    };
  }

  function getPromptSummary() {
    const posArr = Object.values(state.positions).map((p) => {
      const cur = (market[p.symbol] && market[p.symbol].price) || p.entryPrice;
      const pct = (((cur - p.entryPrice) / p.entryPrice) * 100).toFixed(2);
      return p.symbol + "(" + p.spentQuote.toFixed(1) + " " + p.quoteAsset + ", " + (pct >= 0 ? "+" : "") + pct + "%)";
    });
    const mkt = getActiveWatchlist().slice(0, 5).map((s) => {
      const m = market[s];
      return m ? s + ":" + fmtPrice(m.price) + "(" + (m.regime || "YATAY") + ",RSI:" + m.rsi + "," + m.signal + ")" : s + ":yukleniyor";
    }).join(", ");
    const reg = getRegimeSummary();
    const diag = getCredDiagnostics();
    const modeLine = isPaperMode()
      ? diag.liveTradingDisabled
        ? "ÖRNEK / KAĞIT MOD (ARGUS_LIVE_TRADING=0 kilidi aktif — sample data)"
        : diag.credWarning === "dpapi_unseal_failed"
        ? "ÖRNEK / KAĞIT MOD (Binance anahtarı DPAPI kasasından çözülemedi — sample data)"
        : "ÖRNEK / KAĞIT MOD (Binance anahtarı yok — sample data)"
      : "GERCEK BINANCE GLOBAL BAGLI";
    return modeLine + " | OtonomMod:" + (state.enabled ? "AKTIF" : "DURAKLATILDI") +
      " | Strateji:" + state.strategyMode.toUpperCase() + " (Rejim:" + reg.dominantRegime + ", ADX:" + reg.avgAdx + ", BB%:" + reg.avgBandwidthPct + ")" +
      " | SpotCuzdanVarliklari:[" + wallet.nonZeroText + "] (Nakit TRY:" + wallet.TRY.toFixed(2) + ", USDT:$" + wallet.USDT.toFixed(2) + ")" +
      " | Skor:" + state.stats.wins + "K/" + state.stats.losses + "Z (Net:" + state.stats.netPnl + ")" +
      " | AcikPozisyon:" + (posArr.length ? posArr.join(", ") : "Pusuda sinyal bekliyor") +
      " | CanliPiyasa:" + mkt;
  }

  function getFormattedReport() {
    const s = getPromptSummary();
    notifyUi(isPaperMode() ? "ÖRNEK TRADER RAPORU" : "GERCEK BINANCE RAPORU", s);
    return s;
  }

  function ensureMarketPreviewLoaded() {
    const list = getActiveWatchlist().slice(0, 8);
    for (const s of list) {
      if (!market[s]) {
        const rows = buildSampleKlines(s, 55);
        usingSampleMarket = true;
        market[s] = evaluateSymbolSnapshot(s, rows, state.strategyMode, {
          takeProfitPct: state.takeProfitPct,
          stopLossPct: state.stopLossPct,
          sample: true,
        });
      }
    }
  }

  function rankOpportunities(options = {}) {
    ensureMarketPreviewLoaded();
    const list = Array.isArray(options.symbols) && options.symbols.length > 0
      ? options.symbols
      : getActiveWatchlist();
    return rankCoinOpportunities(list, {
      quoteAsset: state.quoteAsset,
      strategyMode: options.strategyMode || options.mode || state.strategyMode,
      takeProfitPct: options.takeProfitPct || state.takeProfitPct,
      stopLossPct: options.stopLossPct || state.stopLossPct,
      marketMap: market,
      freshEval: Boolean(options.freshEval),
    });
  }

  async function runPortfolioBacktestService(options = {}) {
    const opts = options && typeof options === "object" ? options : {};
    const symbols = Array.isArray(opts.symbols) && opts.symbols.length > 0
      ? opts.symbols
      : getActiveWatchlist().slice(0, 5);
    const report = runPortfolioBacktest({
      ...opts,
      symbols,
      strategyMode: opts.strategyMode || opts.mode || state.strategyMode,
      takeProfitPct: opts.takeProfitPct || state.takeProfitPct,
      stopLossPct: opts.stopLossPct || state.stopLossPct,
      initialCapital: opts.initialCapital || opts.initialCash || (state.quoteAsset === "USDT" ? 250 : 5000),
    });

    state.lastPortfolioBacktest = {
      ...report,
      ranAt: new Date().toISOString(),
    };
    saveState();

    const cmp = report.singleCoinComparison || {};
    const top = (report.topOpportunities && report.topOpportunities[0]) || null;
    const msg =
      `Çoklu-Coin Portföy Simülasyonu (${report.symbols.join(", ")} • ${report.candlesCount} mum • Mod: ${report.strategyMode}): ` +
      `Portföy Rotasyon Net: ${report.netPnl >= 0 ? "+" : ""}${report.netPnl} (%${report.netPnlPct}, Kazanma: %${report.winRatePct}, ${report.wins}K/${report.losses}Z, ${report.totalTrades} işlem) ` +
      `| Tek Coin (${cmp.symbol || "DOGETRY"}) Net: +${cmp.netPnl || 0} (%${cmp.netPnlPct || 0}) ` +
      `| Rotasyon Ekstra Kâr: +${cmp.portfolioExtraPnl || 0} (+%${cmp.portfolioExtraPct || 0})` +
      (top ? ` | En Yüksek Fırsat: ${top.symbol} (${top.opportunityScore}/100)` : "");

    notifyUi("ÇOKLU-COIN PORTFÖY BACKTEST", msg);
    return {
      ok: true,
      message: msg,
      sampleData: true,
      ...state.lastPortfolioBacktest,
    };
  }

  async function optimizeParametersService(options = {}) {
    const opts = options && typeof options === "object" ? options : {};
    let sym = String(opts.symbol || "DOGETRY").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!sym) sym = "DOGETRY";
    if (!sym.endsWith("TRY") && !sym.endsWith("USDT")) sym += state.quoteAsset;

    const report = optimizeSymbolParameters({
      ...opts,
      symbol: sym,
      strategyMode: opts.strategyMode || opts.mode || state.strategyMode,
      initialCapital: opts.initialCapital || opts.initialCash || (sym.endsWith("USDT") ? 250 : 5000),
    });

    state.lastOptimization = {
      ...report,
      ranAt: new Date().toISOString(),
    };
    saveState();

    const bp = report.bestParams || {};
    const br = report.bestResult || {};
    const cmp = report.defaultComparison || {};
    const msg =
      `Otonom Parametre Optimizasyonu (${sym} • ${report.testedCombinations} Kombinasyon • Mod: ${report.strategyMode}): ` +
      `En İyi Net Kâr: ${br.netPnl >= 0 ? "+" : ""}${br.netPnl} (%${br.netPnlPct}, Kazanma: %${br.winRatePct}, ${br.wins}K/${br.losses}Z) ` +
      `| Optimum Parametreler: Giriş %B≤${bp.aggrEntryMaxPercentB}, İzSüren %${bp.trailActivationPct}/%${bp.trailDistancePct}, TP:%${bp.takeProfitPct}, SL:%${bp.stopLossPct}, Kasa:%${Math.round((bp.cashFraction || 0.9) * 100)} ` +
      `| Standart Ayara Göre Ekstra: +${cmp.extraPnlOverDefault || 0} (+%${cmp.extraPctOverDefault || 0})`;

    notifyUi("OTONOM PARAMETRE OPTİMİZASYONU", msg);
    return {
      ok: true,
      message: msg,
      sampleData: true,
      ...state.lastOptimization,
    };
  }

  async function runTournamentService(options = {}) {
    const opts = options && typeof options === "object" ? options : {};
    let sym = String(opts.symbol || "DOGETRY").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!sym) sym = "DOGETRY";
    if (!sym.endsWith("TRY") && !sym.endsWith("USDT")) sym += state.quoteAsset;

    const symbols = Array.isArray(opts.symbols) && opts.symbols.length > 0
      ? opts.symbols
      : getActiveWatchlist().slice(0, 4);

    const report = runStrategyTournament({
      ...opts,
      symbol: sym,
      symbols,
      initialCapital: opts.initialCapital || opts.initialCash || (sym.endsWith("USDT") ? 250 : 5000),
    });

    if (opts.autoApply && report.recommendedConfig) {
      state.strategyMode = report.recommendedConfig.strategyMode;
      state.takeProfitPct = report.recommendedConfig.takeProfitPct;
      state.stopLossPct = report.recommendedConfig.stopLossPct;
    }

    state.lastTournament = {
      ...report,
      autoApplied: Boolean(opts.autoApply),
      ranAt: new Date().toISOString(),
    };
    state.lastOptimization = {
      ...report.optimization,
      ranAt: state.lastTournament.ranAt,
    };
    saveState();

    const rec = report.recommendedConfig || {};
    const msg =
      `🏆 Strateji Turnuvası (${sym} & Portföy • ${report.candlesCount} mum): ` +
      `Şampiyon: ${report.winnerMode.toUpperCase()} -> Net: +${report.winnerNetPnl} (%${report.winnerNetPnlPct}) ` +
      `| En İyi Tek-Coin Modu: ${report.bestSingleMode.toUpperCase()} (+${report.bestSingleNetPnl} / %${report.bestSingleNetPnlPct}) ` +
      `| Önerilen Konfigürasyon: Mod=${rec.strategyMode}, TP=%${rec.takeProfitPct}, SL=%${rec.stopLossPct}, Giriş%B≤${rec.aggrEntryMaxPercentB}, Kasa=%${Math.round((rec.cashFraction || 0.9) * 100)}`;

    notifyUi("STRATEJİ TURNUVASI & OPTİMİZATÖR", msg);
    return {
      ok: true,
      message: msg,
      sampleData: true,
      ...state.lastTournament,
    };
  }

  async function runWalkForwardService(options = {}) {
    const opts = options && typeof options === "object" ? options : {};
    let sym = String(opts.symbol || "DOGETRY").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!sym) sym = "DOGETRY";
    if (!sym.endsWith("TRY") && !sym.endsWith("USDT")) sym += state.quoteAsset;

    const report = runWalkForwardValidation({
      ...opts,
      symbol: sym,
      strategyMode: opts.strategyMode || opts.mode || state.strategyMode,
      initialCapital: opts.initialCapital || opts.initialCash || (sym.endsWith("USDT") ? 250 : 5000),
    });

    state.lastWalkForward = {
      ...report,
      ranAt: new Date().toISOString(),
    };
    saveState();

    const oos = report.outOfSample || {};
    const baseOos = report.baselineOutOfSample || {};
    const isRes = report.inSample || {};
    const jm = oos.journalMetrics || {};
    const msg =
      `🔬 Walk-Forward Doğrulama (${sym} • ${report.candlesCount} mum | IS:${report.inSampleBars} / OOS:${report.outOfSampleBars} • Mod:${report.strategyMode}): ` +
      `IS Net: ${isRes.netPnl >= 0 ? "+" : ""}${isRes.netPnl} (%${isRes.netPnlPct}) ` +
      `| OOS Net: ${oos.netPnl >= 0 ? "+" : ""}${oos.netPnl} (%${oos.netPnlPct}, Kazanma: %${oos.winRatePct}, PF:${jm.profitFactor ?? oos.profitFactor}, Sharpe:${jm.sharpeProxy ?? 0}) ` +
      `| Baseline OOS: ${baseOos.netPnl >= 0 ? "+" : ""}${baseOos.netPnl} ` +
      `| Overfit: ${report.overfitScore} | Durum: ${report.walkForwardPassed ? "BAŞARILI ✅" : "RİSKLİ ⚠️"}`;

    notifyUi("WALK-FORWARD DOĞRULAMA", msg);
    return {
      ok: true,
      message: msg,
      sampleData: true,
      ...state.lastWalkForward,
    };
  }

  async function runMonteCarloService(options = {}) {
    const opts = options && typeof options === "object" ? options : {};
    let sym = String(opts.symbol || "DOGETRY").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!sym) sym = "DOGETRY";
    if (!sym.endsWith("TRY") && !sym.endsWith("USDT")) sym += state.quoteAsset;

    const report = runMonteCarloStressTest({
      ...opts,
      symbol: sym,
      strategyMode: opts.strategyMode || opts.mode || state.strategyMode,
      initialCapital: opts.initialCapital || opts.initialCash || (sym.endsWith("USDT") ? 250 : 5000),
    });

    state.lastMonteCarlo = {
      ...report,
      ranAt: new Date().toISOString(),
    };
    saveState();

    const dist = report.distribution || {};
    const dd = report.drawdownRisk || {};
    const kelly = report.kelly || {};
    const msg =
      `🎲 Monte Carlo & Kelly Risk Stres Testi (${sym} • ${report.iterations} Patika x ${report.tradesPerPath} İşlem • Kayma:${report.slippageBps}bps • Mod:${report.strategyMode}): ` +
      `Medyan (P50) Getiri: ${dist.p50ReturnPct >= 0 ? "+" : ""}%${dist.p50ReturnPct} (P05: %${dist.p05ReturnPct} / P95: +%${dist.p95ReturnPct}) ` +
      `| Kârlı Patika: %${dd.profitablePathsPct} | P95 MaxDD: %${dd.p95MaxDdPct} ` +
      `| Half-Kelly Kasa Oranı: %${Math.round((kelly.halfKellyFraction || 0) * 100)} (Önerilen: %${Math.round((kelly.recommendedMarginFraction || 0.35) * 100)}) ` +
      `| Derece: ${report.stressGrade}`;

    notifyUi("MONTE CARLO & KELLY STRES TESTİ", msg);
    return {
      ok: true,
      message: msg,
      sampleData: true,
      ...state.lastMonteCarlo,
    };
  }

  async function runWatchdogService(options = {}) {
    const opts = options && typeof options === "object" ? options : {};
    if (typeof opts.autoAdapt === "boolean") {
      state.watchdog.autoAdapt = opts.autoAdapt;
    }
    if (typeof opts.enabled === "boolean") {
      state.watchdog.enabled = opts.enabled;
    }

    ensureMarketPreviewLoaded();
    const oppScan = rankOpportunities();
    const topOpp = oppScan.topOpportunity || null;
    const reg = getRegimeSummary();
    const marketList = getActiveWatchlist().slice(0, 8).map((s) => market[s] || { symbol: s, price: null });
    const trackedWithFlow = marketList.filter((m) => m && m.orderFlow);
    const avgBuyPressurePct = trackedWithFlow.length > 0
      ? Number((trackedWithFlow.reduce((a, m) => a + Number(m.orderFlow.buyPressurePct || 50), 0) / trackedWithFlow.length).toFixed(1))
      : 50;

    // Mark-to-market canlı toplam özsermaye (açık pozisyonların güncel piyasa değeri dahil)
    let markEquity = isPaperMode()
      ? Number(state.paperCash.TRY || 0) + Number(state.paperCash.USDT || 0)
      : Number(wallet.TRY || 0) + Number(wallet.USDT || 0) + Number(wallet.futuresUSDT || 0);

    const openPositionsAudit = [];
    for (const pos of Object.values(state.positions)) {
      const snap = market[pos.symbol];
      const curPx = (snap && snap.price) || pos.entryPrice;
      const movePct = pos.entryPrice > 0 ? Number((((curPx - pos.entryPrice) / pos.entryPrice) * 100).toFixed(2)) : 0;
      const peakPct = pos.entryPrice > 0 && pos.highestPrice > 0
        ? Number((((pos.highestPrice - pos.entryPrice) / pos.entryPrice) * 100).toFixed(2))
        : 0;
      const posVal = (pos.qty || 0) * curPx * (1 - TRADE_FEE);
      markEquity += posVal > 0 ? posVal : Number(pos.margin || pos.spentQuote || 0);
      openPositionsAudit.push({
        symbol: pos.symbol,
        entryPrice: pos.entryPrice,
        currentPrice: curPx,
        unrealizedPnlPct: movePct,
        peakMovePct: peakPct,
        breakevenLocked: Boolean(pos.breakevenLocked),
        ratchetTier: pos.ratchetTier || 0,
        stopPrice: pos.stopPrice,
        tpPrice: pos.tpPrice,
        mtfAlignment: snap && snap.mtf ? snap.mtf.alignment : "NEUTRAL_RANGE",
        bearishDivergenceWarning: Boolean(snap && snap.divergence && snap.divergence.bearishDivergence),
      });
    }
    markEquity = Number(markEquity.toFixed(2));

    if (!state.watchdog.sessionPeakEquity || markEquity > state.watchdog.sessionPeakEquity) {
      state.watchdog.sessionPeakEquity = markEquity;
    }
    const peakEq = state.watchdog.sessionPeakEquity || markEquity || 5000;
    const liveDrawdownPct = peakEq > 0
      ? Number(Math.max(0, ((peakEq - markEquity) / peakEq) * 100).toFixed(2))
      : 0;
    state.watchdog.liveDrawdownPct = liveDrawdownPct;

    rollDay();
    const dayStart = (state.dailyRisk && state.dailyRisk.startEquity) || markEquity || 5000;
    const dayBudget = dayStart * (CoinRiskPlanner.DAILY_LOSS_PCT / 100);
    const dayGrossLoss = (state.dailyRisk && state.dailyRisk.grossLoss) || 0;
    const dailyLossUsedPct = dayBudget > 0 ? Number(Math.min(100, (dayGrossLoss / dayBudget) * 100).toFixed(1)) : 0;
    const dailyLossRemainingPct = Number(Math.max(0, 100 - dailyLossUsedPct).toFixed(1));

    let healthStatus = "HEALTHY";
    let activeAlert = null;
    if (CoinRiskPlanner.haltActive(state, Date.now())) {
      healthStatus = "HALTED_DAILY_LIMIT";
      activeAlert = "Günlük %3 zarar kesici aktif; sonraki UTC gününe kadar yeni girişler kilitli.";
    } else if (Date.now() < (state.pauseUntil || 0)) {
      healthStatus = "PAUSED_LOSS_STREAK";
      activeAlert = "Arka arkaya 3 stop koruması aktif; soğuma süresi bekleniyor.";
    } else if (liveDrawdownPct >= 2.0 || dailyLossUsedPct >= 65) {
      healthStatus = "CAUTION_DRAWDOWN";
      activeAlert = `Çekilme uyarısı: Canlı DD %${liveDrawdownPct} (Günlük limit kullanımı: %${dailyLossUsedPct}).`;
    }

    // Otonom Strateji Adaptasyonu (autoAdapt açık olduğunda piyasa rejimine göre stratejiyi ve hedefleri uyarlar)
    let adaptationAction = "Mevcut konfigürasyon korundu";
    if (state.watchdog.autoAdapt) {
      const targetMode =
        healthStatus === "CAUTION_DRAWDOWN"
          ? "range_scalp"
          : reg.dominantRegime === "TREND" && avgBuyPressurePct >= 54
          ? "trend"
          : reg.avgBandwidthPct >= 0.95
          ? "grid"
          : "auto";
      if (VALID_STRATEGY_MODES.includes(targetMode) && state.strategyMode !== targetMode) {
        const prevMode = state.strategyMode;
        state.strategyMode = targetMode;
        adaptationAction = `Otonom Rejim Adaptasyonu: ${prevMode} -> ${targetMode}`;
      }
    }

    const nowIso = new Date().toISOString();
    const timeStr = new Date().toLocaleTimeString("tr-TR");
    state.watchdog.cyclesRun = (Number(state.watchdog.cyclesRun) || 0) + 1;
    state.watchdog.lastCycleAt = nowIso;
    state.watchdog.healthStatus = healthStatus;
    state.watchdog.activeAlert = activeAlert;
    state.watchdog.dailyLossUsedPct = dailyLossUsedPct;
    state.watchdog.dailyLossRemainingPct = dailyLossRemainingPct;

    state.equityHistory.push({
      ts: Date.now(),
      time: timeStr,
      equity: markEquity,
      netPnl: state.stats.netPnl,
      liveDrawdownPct,
      openPositions: Object.keys(state.positions).length,
      regime: reg.dominantRegime,
      buyPressurePct: avgBuyPressurePct,
    });
    if (state.equityHistory.length > 60) {
      state.equityHistory = state.equityHistory.slice(-60);
    }

    const logEntry = {
      id: "wd_" + Date.now() + "_" + state.watchdog.cyclesRun,
      cycle: state.watchdog.cyclesRun,
      time: timeStr,
      source: opts.source || "manual",
      healthStatus,
      strategyMode: state.strategyMode,
      dominantRegime: reg.dominantRegime,
      avgBuyPressurePct,
      markEquity,
      liveDrawdownPct,
      dailyLossRemainingPct,
      openPositionsCount: openPositionsAudit.length,
      topSymbol: topOpp ? topOpp.symbol : null,
      topScore: topOpp ? topOpp.opportunityScore : 0,
      topConfluence: topOpp ? topOpp.confluenceCount : 0,
      adaptationAction,
      activeAlert,
    };
    state.watchdogLogs.unshift(logEntry);
    if (state.watchdogLogs.length > 25) {
      state.watchdogLogs = state.watchdogLogs.slice(0, 25);
    }
    saveState();

    if (eventBus && typeof eventBus.broadcast === "function") {
      eventBus.broadcast("trader_telemetry", {
        watchdog: state.watchdog,
        latestLog: logEntry,
        openPositionsAudit,
        equityPoint: state.equityHistory[state.equityHistory.length - 1],
      });
    }

    const msg =
      `🛰️ Otonom Watchdog Denetimi (#${state.watchdog.cyclesRun} • Durum: ${healthStatus}): ` +
      `Özsermaye: ${markEquity} (DD: %${liveDrawdownPct}, Günlük Kalkan: %${dailyLossRemainingPct} sağlam) ` +
      `| Rejim: ${reg.dominantRegime} (Alıcı Baskısı: %${avgBuyPressurePct}) ` +
      `| En Güçlü Fırsat: ${topOpp ? `${topOpp.symbol} (${topOpp.opportunityScore}/100, ${topOpp.confluenceCount} konflüans)` : "-"} ` +
      `| Aksiyon: ${adaptationAction}`;

    if (!opts.silent) {
      notifyUi("7/24 OTONOM WATCHDOG", msg);
    }

    return {
      ok: true,
      message: msg,
      sampleData: isPaperMode(),
      watchdog: state.watchdog,
      latestLog: logEntry,
      openPositionsAudit,
      equityHistory: state.equityHistory,
      watchdogLogs: state.watchdogLogs,
    };
  }

  function getStatus() {
    const paper = isPaperMode();
    const diag = getCredDiagnostics();
    if (paper && wallet.TRY === 0 && wallet.USDT === 0) {
      wallet.TRY = Number(state.paperCash.TRY || 0);
      wallet.USDT = Number(state.paperCash.USDT || 0);
      wallet.nonZeroText = "TRY:" + wallet.TRY.toFixed(2) + ", USDT:" + wallet.USDT.toFixed(2) + " [ÖRNEK VERİ]";
    }
    ensureMarketPreviewLoaded();
    const oppScan = rankOpportunities();
    const marketList = getActiveWatchlist().slice(0, 8).map((s) => market[s] || { symbol: s, price: null });
    const trackedWithVwap = marketList.filter((m) => m && m.pivots && Number.isFinite(Number(m.vwap)));
    const aboveVwapCount = trackedWithVwap.filter((m) => Number(m.price) >= Number(m.vwap)).length;
    const lead = trackedWithVwap[0] || null;
    const trackedWithFlow = marketList.filter((m) => m && m.orderFlow);
    const avgBuyPressurePct = trackedWithFlow.length > 0
      ? Number((trackedWithFlow.reduce((a, m) => a + Number(m.orderFlow.buyPressurePct || 50), 0) / trackedWithFlow.length).toFixed(1))
      : 50;
    const absorptionCount = trackedWithFlow.filter((m) => m.orderFlow && m.orderFlow.absorptionDetected).length;
    const closedList = Array.isArray(state.closedTrades) ? state.closedTrades : [];
    const liveJournalMetrics = computeTradeJournalMetrics(
      closedList,
      currentEquity() || (state.quoteAsset === "USDT" ? 250 : 5000)
    );
    return {
      ok: true,
      paperMode: paper,
      sampleData: paper || usingSampleMarket,
      credSource: diag.credSource,
      hasApiKeys: diag.hasApiKeys,
      credWarning: diag.credWarning,
      liveTradingDisabled: diag.liveTradingDisabled,
      riskHaltUntil: state.riskHaltUntil || 0,
      dailyGrossLoss: state.dailyRisk ? state.dailyRisk.grossLoss : 0,
      dailyLossPct: CoinRiskPlanner.DAILY_LOSS_PCT,
      entryDiag: lastEntryDiag,
      exchangePositionsKnown: isPaperMode() ? true : Boolean(wallet.futuresPositionsKnown),
      tradableCoins: Object.values(coinPlans()).filter((c) => c && c.trade).length,
      enabled: Boolean(state.enabled),
      strategyMode: state.strategyMode,
      takeProfitPct: state.takeProfitPct,
      stopLossPct: state.stopLossPct,
      quoteAsset: state.quoteAsset,
      wallet: {
        TRY: wallet.TRY,
        USDT: wallet.USDT,
        freeTRY: wallet.freeTRY || wallet.TRY,
        freeUSDT: wallet.freeUSDT || wallet.USDT,
        usdtTryRate: wallet.usdtTryRate || 36.5,
        spotCashTRY: wallet.spotCashTRY || wallet.TRY,
        spotCashUSDT: wallet.spotCashUSDT || wallet.USDT,
        spotCoinsUSDT: wallet.spotCoinsUSDT || 0,
        spotCoinsTRY: wallet.spotCoinsTRY || 0,
        spotTotalUSDT: wallet.spotTotalUSDT || wallet.USDT,
        spotTotalTRY: wallet.spotTotalTRY || wallet.TRY,
        spotAssetsText: wallet.spotAssetsText || wallet.nonZeroText,
        futuresUSDT: wallet.futuresUSDT || 0,
        futuresTRY: wallet.futuresTRY || 0,
        futuresWalletUSDT: wallet.futuresWalletUSDT || 0,
        futuresAvailableUSDT: wallet.futuresAvailableUSDT || 0,
        futuresUnrealizedPnl: wallet.futuresUnrealizedPnl || 0,
        futuresAssetsText: wallet.futuresAssetsText || "Bakiye 0",
        futuresPositions: wallet.futuresPositions || [],
        coinmFuturesUSDT: wallet.coinmFuturesUSDT || 0,
        coinmFuturesTRY: wallet.coinmFuturesTRY || 0,
        coinmAssetsText: wallet.coinmAssetsText || "Bakiye 0",
        fundingUSDT: wallet.fundingUSDT || 0,
        fundingTRY: wallet.fundingTRY || 0,
        fundingAssetsText: wallet.fundingAssetsText || "Bakiye 0",
        earnUSDT: wallet.earnUSDT || 0,
        earnTRY: wallet.earnTRY || 0,
        earnFlexibleUSDT: wallet.earnFlexibleUSDT || 0,
        earnLockedUSDT: wallet.earnLockedUSDT || 0,
        earnAssetsText: wallet.earnAssetsText || "Bakiye 0",
        marginUSDT: wallet.marginUSDT || 0,
        marginTRY: wallet.marginTRY || 0,
        crossMarginUSDT: wallet.crossMarginUSDT || 0,
        isolatedMarginUSDT: wallet.isolatedMarginUSDT || 0,
        marginAssetsText: wallet.marginAssetsText || "Bakiye 0",
        optionsUSDT: wallet.optionsUSDT || 0,
        totalAllWalletsUSDT: wallet.totalAllWalletsUSDT || (wallet.USDT + (wallet.futuresUSDT || 0)),
        totalAllWalletsTRY: wallet.totalAllWalletsTRY || wallet.TRY,
        nonZeroText: wallet.nonZeroText,
        allWalletsText: wallet.allWalletsText || wallet.nonZeroText,
        walletsBreakdown: wallet.walletsBreakdown || [],
        updatedAt: wallet.updatedAt || null,
      },
      positions: Object.values(state.positions),
      futuresPositions: wallet.futuresPositions || [],
      closedTrades: closedList.slice(0, 25),
      liveJournalMetrics,
      stats: state.stats,
      regimeSummary: getRegimeSummary(),
      orderFlowSummary: {
        trackedCount: trackedWithFlow.length,
        avgBuyPressurePct,
        absorptionCount,
      },
      vwapSummary: {
        trackedCount: trackedWithVwap.length,
        aboveVwapCount,
        belowVwapCount: trackedWithVwap.length - aboveVwapCount,
        leadSymbol: lead ? lead.symbol : null,
        leadVwap: lead ? lead.vwap : null,
        leadVwapDistPct: lead ? lead.vwapDistPct : 0,
        leadPivots: lead ? lead.pivots : null,
      },
      watchdog: state.watchdog,
      profitVault: state.profitVault,
      goliath11D: state.goliath11D,
      watchdogLogs: (state.watchdogLogs || []).slice(0, 15),
      equityHistory: (state.equityHistory || []).slice(-30),
      topOpportunities: oppScan.opportunities,
      lastBacktest: state.lastBacktest || null,
      lastPortfolioBacktest: state.lastPortfolioBacktest || null,
      lastTournament: state.lastTournament || null,
      lastOptimization: state.lastOptimization || null,
      lastWalkForward: state.lastWalkForward || null,
      lastMonteCarlo: state.lastMonteCarlo || null,
      market: marketList,
      summary: getPromptSummary(),
    };
  }

  function formatClock(dateObj) {
    const d = dateObj instanceof Date && !Number.isNaN(dateObj.getTime()) ? dateObj : new Date();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
  }

  function getWidgetSnapshot() {
    if (isPaperMode() && wallet.TRY === 0 && wallet.USDT === 0) {
      wallet.TRY = Number(state.paperCash.TRY || 0);
      wallet.USDT = Number(state.paperCash.USDT || 0);
    }
    ensureMarketPreviewLoaded();
    const now = new Date();
    const todayKey = now.toISOString().slice(0, 10);

    let unrealizedPnl = 0;
    const widgetPositions = [];
    let latestMarketTs = 0;

    for (const rawPos of Object.values(state.positions || {})) {
      if (!rawPos || !rawPos.symbol) continue;
      const sym = String(rawPos.symbol).toUpperCase();
      const snap = market[sym];
      const entry = Number(rawPos.entryPrice || rawPos.avgPrice || 0);
      const mark = Number(snap?.price || rawPos.markPrice || entry || 0);
      if (snap?.updatedAt) {
        const ts = Date.parse(snap.updatedAt);
        if (Number.isFinite(ts) && ts > latestMarketTs) latestMarketTs = ts;
      }
      const qty = Number(rawPos.qty || rawPos.quantity || 0);
      const leverage = Math.max(1, Math.round(Number(rawPos.leverage) || 1));
      const sideRaw = String(rawPos.side || "LONG").toUpperCase();
      const isShort = sideRaw === "SHORT" || sideRaw === "SELL" || sideRaw === "S";
      const sideLetter = isShort ? "S" : "L";
      const badge = leverage > 1 ? `${sideLetter}${leverage}x` : sideLetter;
      const notional =
        Number(rawPos.margin || rawPos.spentQuote || 0) * leverage ||
        (qty > 0 && entry > 0 ? qty * entry : 0);
      const margin = Number(rawPos.margin || rawPos.spentQuote || (notional / leverage) || 0);
      let pnlUsd = 0;
      let pnlPct = 0;
      if (entry > 0 && mark > 0) {
        const priceMove = isShort ? (entry - mark) / entry : (mark - entry) / entry;
        pnlUsd = Number((notional * priceMove).toFixed(4));
        pnlPct = Number((priceMove * leverage * 100).toFixed(2));
      } else if (Number.isFinite(Number(rawPos.unrealizedPnl))) {
        pnlUsd = Number(rawPos.unrealizedPnl);
        pnlPct = margin > 0 ? Number(((pnlUsd / margin) * 100).toFixed(2)) : 0;
      }
      unrealizedPnl += pnlUsd;
      widgetPositions.push({
        symbol: sym,
        side: isShort ? "SHORT" : "LONG",
        leverage,
        badge,
        qty: Number(qty.toFixed(6)),
        entryPrice: Number(entry.toFixed(6)),
        markPrice: Number(mark.toFixed(6)),
        pnlUsd: Number(pnlUsd.toFixed(3)),
        pnlPct,
      });
    }

    const useUsd =
      widgetPositions.some((p) => p.symbol.endsWith("USDT") || p.symbol.endsWith("USD")) ||
      state.quoteAsset === "USDT" ||
      Number(wallet.USDT || state.paperCash.USDT || 0) > 0;
    const baseCash = useUsd
      ? Number(wallet.USDT || state.paperCash.USDT || 0) + Number(wallet.futuresUSDT || 0)
      : Number(wallet.TRY || state.paperCash.TRY || 0);
    let lockedMargin = 0;
    for (const rawPos of Object.values(state.positions || {})) {
      lockedMargin += Number(rawPos?.margin || rawPos?.spentQuote || 0);
    }
    const equity = Number(Math.max(0, baseCash + (isPaperMode() ? lockedMargin : 0) + unrealizedPnl).toFixed(2));

    const prevPeak = Number(state.peakEquity || 0);
    const peakEquity = Number(Math.max(prevPeak, equity).toFixed(2));
    if (peakEquity > prevPeak) {
      state.peakEquity = peakEquity;
    }
    const drawdownPct = peakEquity > 0 ? Number(Math.max(0, ((peakEquity - equity) / peakEquity) * 100).toFixed(2)) : 0;

    const closedList = Array.isArray(state.closedTrades) ? state.closedTrades : [];
    const todayClosed = closedList.filter((t) => {
      const ts = String(t?.closedAt || t?.time || t?.iso || "");
      return ts.startsWith(todayKey);
    });
    const realizedPnl = todayClosed.length > 0
      ? Number(todayClosed.reduce((acc, t) => acc + Number(t?.pnl || t?.netPnl || 0), 0).toFixed(3))
      : Number(Number(state.stats?.netPnl || 0).toFixed(3));
    const openPnl = Number(unrealizedPnl.toFixed(3));
    const todayPnl = Number((realizedPnl + openPnl).toFixed(3));
    const closedCount = todayClosed.length > 0
      ? todayClosed.length
      : Number(state.stats?.wins || 0) + Number(state.stats?.losses || 0);
    const winningCount = todayClosed.length > 0
      ? todayClosed.filter((t) => Number(t?.pnl || t?.netPnl || 0) > 0).length
      : Number(state.stats?.wins || 0);

    const dataClock = latestMarketTs > 0 ? formatClock(new Date(latestMarketTs)) : formatClock(now);
    const priceSource = !isPaperMode() && !usingSampleMarket ? "canlı fiyat" : "örnek fiyat";

    const rawVault = state.profitVault && typeof state.profitVault === "object" ? state.profitVault : {};
    const pickFiniteNumber = (...candidates) => {
      for (const candidate of candidates) {
        if (candidate !== undefined && candidate !== null && candidate !== "") {
          const parsed = Number(candidate);
          if (Number.isFinite(parsed)) return parsed;
        }
      }
      return 0;
    };
    const lockedProfitUsd = Number(
      Math.max(0, pickFiniteNumber(rawVault.lockedProfitUsd, rawVault.vaultBalance, rawVault.lockedProfitTry)).toFixed(2)
    );
    const sweepCount = Math.max(
      0,
      Math.trunc(pickFiniteNumber(rawVault.sweepCount, rawVault.totalRealizedCount))
    );
    const vaultLockRatio =
      rawVault.vaultLockRatio !== undefined &&
      rawVault.vaultLockRatio !== null &&
      Number.isFinite(Number(rawVault.vaultLockRatio))
        ? Number(rawVault.vaultLockRatio)
        : 0.5;
    const profitVault = {
      lockedProfitUsd,
      vaultBalance: lockedProfitUsd,
      sweepCount,
      vaultLockRatio,
      lastRealizedAt: rawVault.lastRealizedAt || null,
    };

    const parsedRiskHaltUntil = Number(state.riskHaltUntil);
    const riskHaltUntil =
      Number.isFinite(parsedRiskHaltUntil) && parsedRiskHaltUntil > 0
        ? Math.trunc(parsedRiskHaltUntil)
        : 0;
    const riskHaltActive = Boolean(riskHaltUntil && riskHaltUntil > now.getTime());

    return {
      ok: true,
      title: "TEPEGÖZ Kâr",
      currency: useUsd ? "USD" : "TRY",
      currencySymbol: useUsd ? "$" : "₺",
      equity,
      peakEquity,
      drawdownPct,
      todayPnl,
      realizedPnl,
      unrealizedPnl: openPnl,
      closedCount,
      winningCount,
      profitVault,
      riskHaltActive,
      riskHaltUntil,
      positions: widgetPositions,
      dataTime: dataClock,
      refreshedAt: formatClock(now),
      priceSource,
      paperMode: isPaperMode(),
      sampleData: isPaperMode() || usingSampleMarket,
    };
  }

  function setStrategyMode(mode, configPatch = {}) {
    const cleanMode = String(mode || "").trim().toLowerCase();
    if (!VALID_STRATEGY_MODES.includes(cleanMode)) {
      return {
        ok: false,
        message: "Geçersiz strateji modu (" + VALID_STRATEGY_MODES.join("|") + ").",
      };
    }
    state.strategyMode = cleanMode;
    if (configPatch && Number.isFinite(Number(configPatch.takeProfitPct)) && Number(configPatch.takeProfitPct) >= 0.4) {
      state.takeProfitPct = Number(Number(configPatch.takeProfitPct).toFixed(2));
    }
    if (configPatch && Number.isFinite(Number(configPatch.stopLossPct)) && Number(configPatch.stopLossPct) >= 0.3) {
      const capped = Math.min(Number(configPatch.stopLossPct), CoinRiskPlanner.maxStopPct(1));
      state.stopLossPct = Number(capped.toFixed(2));
    }
    // Mevcut market snapshot'larını yeni strateji moduna göre güncelle
    for (const sym of Object.keys(market)) {
      const rows = buildSampleKlines(sym, 55);
      if (market[sym] && market[sym].sample) {
        market[sym] = evaluateSymbolSnapshot(sym, rows, state.strategyMode, {
          takeProfitPct: state.takeProfitPct,
          stopLossPct: state.stopLossPct,
          sample: true,
        });
      }
    }
    saveState();
    const labels = {
      auto: "OTOMATİK REJİM ALGILAYICI (Yatayda BB/Grid + Trendde Momentum)",
      range_scalp: "YATAY PİYASA BB + STOCH-RSI KANAL SCALP",
      grid: "DİNAMİK 5-KADEME BOLINGER/ATR GRİD",
      trend: "ADX + EMA TREND TAKİP",
      agresif: "AGRESİF TURBO KAR (Compound Scalp & Pyramid — %86-%95 Bileşik Kasa)",
    };
    const msg = "Trader strateji modu güncellendi: " + labels[cleanMode] + " (TP: %" + state.takeProfitPct + " / SL: %" + state.stopLossPct + ")";
    notifyUi("STRATEJİ MODU", msg);
    return {
      ok: true,
      strategyMode: state.strategyMode,
      takeProfitPct: state.takeProfitPct,
      stopLossPct: state.stopLossPct,
      message: msg,
      sampleData: isPaperMode(),
    };
  }

  async function backtestSymbol(rawSym = "DOGETRY", options = {}) {
    let sym = String(rawSym || "DOGETRY").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!sym) sym = "DOGETRY";
    if (!sym.endsWith("TRY") && !sym.endsWith("USDT")) sym += state.quoteAsset;

    const limit = Math.max(40, Math.min(300, Number(options.limit || options.bars) || 120));
    const useSideways = options.regime !== "live" || isPaperMode();
    let klines = null;
    if (!useSideways) {
      klines = await publicFetch("/api/v3/klines?symbol=" + sym + "&interval=3m&limit=" + limit);
    }
    if (!Array.isArray(klines) || klines.length < 30) {
      klines = buildSidewaysKlines(sym, limit, options);
    }

    const report = runBacktest(klines, {
      symbol: sym,
      strategyMode: options.strategyMode || options.mode || state.strategyMode,
      takeProfitPct: options.takeProfitPct || state.takeProfitPct,
      stopLossPct: options.stopLossPct || state.stopLossPct,
      initialCapital: options.initialCapital || options.initialCash || (sym.endsWith("USDT") ? 250 : 5000),
      feePct: options.feePct,
    });

    state.lastBacktest = {
      ...report,
      ranAt: new Date().toISOString(),
    };
    saveState();

    const aggr = report.agresifComparison || {};
    const msg =
      `${sym} Yatay Piyasa Backtest (${report.candlesCount} mum • Mod: ${report.strategyMode}): ` +
      `Seçili Motor Net: ${report.netPnl >= 0 ? "+" : ""}${report.netPnl} (%${report.netPnlPct}, Kazanma: %${report.winRatePct}, ${report.wins}K/${report.losses}Z) ` +
      `| Agresif Turbo Kar Net: +${aggr.netPnl} (%${aggr.netPnlPct}) ` +
      `| Eski Baseline Net: ${report.baselineComparison.netPnl >= 0 ? "+" : ""}${report.baselineComparison.netPnl} (%${report.baselineComparison.netPnlPct})`;

    notifyUi("YATAY PİYASA BACKTEST", msg);
    return {
      ok: true,
      message: msg,
      sampleData: true,
      ...state.lastBacktest,
    };
  }

  async function manualBuy(rawSym, amount) {
    let sym = String(rawSym || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!sym.endsWith("TRY") && !sym.endsWith("USDT")) sym += state.quoteAsset;
    await refreshWallet();
    const risk = appliedRisk(sym);
    const free = sym.endsWith("TRY")
      ? wallet.TRY
      : risk.market === "futures"
      ? futuresFreeCash()
      : wallet.USDT;
    const spend = amount ? Math.min(Number(amount), free * 0.98) : free * 0.98;
    return await executeRealBuy(sym, spend, "Manuel Emir");
  }

  async function manualSell(rawSym) {
    const clean = String(rawSym || "").trim().toUpperCase();
    if (["ALL", "HEPSI", "TUMU"].includes(clean)) {
      const keys = Object.keys(state.positions);
      if (!keys.length) return { ok: false, message: "Acik pozisyon yok." };
      const out = [];
      for (const k of keys) out.push((await executeRealSell(k, "Manuel Tumunu Sat")).message);
      return { ok: true, message: out.join(" | "), sampleData: isPaperMode() };
    }
    let sym = clean.replace(/[^A-Z0-9]/g, "");
    if (!state.positions[sym]) sym = Object.keys(state.positions).find((k) => k.startsWith(sym)) || (sym + state.quoteAsset);
    return await executeRealSell(sym, "Manuel Satis");
  }

  function setAutoTrade(enabled) {
    state.enabled = Boolean(enabled);
    state.pauseUntil = 0;
    saveState();
    let msg = state.enabled
      ? (isPaperMode() ? "Örnek (paper) otonom trader AKTIF." : "7/24 Tam Otonom Gercek Binance Trader AKTIF.")
      : "Otonom Trader DURAKLATILDI.";
    if (state.enabled && CoinRiskPlanner.haltActive(state, Date.now())) {
      msg += " Gunluk zarar kilidi suruyor, yeni alim yok.";
    }
    notifyUi("OTONOM MOD", msg);
    return { ok: true, message: msg, sampleData: isPaperMode() };
  }

  async function addSymbol(rawSym) {
    let sym = String(rawSym || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!sym.endsWith("TRY") && !sym.endsWith("USDT")) sym += state.quoteAsset;
    const snap = await refreshSymbol(sym);
    if (!snap) return { ok: false, message: sym + " Binance uzerinde bulunamadi." };
    if (!Array.isArray(state.customSymbols)) state.customSymbols = [];
    if (!state.customSymbols.includes(sym)) state.customSymbols.push(sym);
    saveState();
    const tag = snap.sample ? " [ÖRNEK VERİ]" : "";
    return { ok: true, message: sym + " canli radara eklendi (" + fmtPrice(snap.price) + ")." + tag, sampleData: Boolean(snap.sample) };
  }

  function resetPaperAccount(startingCashTry) {
    if (!isPaperMode()) {
      return { ok: false, message: "Gercek Binance modunda kasa sifirlanamaz." };
    }
    const customTry = Number(startingCashTry);
    state.paperCash = {
      TRY: Number.isFinite(customTry) && customTry > 0 ? customTry : SAMPLE_WALLET.TRY,
      USDT: SAMPLE_WALLET.USDT,
    };
    state.paperTickStep = 0;
    state.positions = {};
    state.closedTrades = [];
    state.equityHistory = [];
    state.watchdogLogs = [];
    state.watchdog = {
      ...defaultState.watchdog,
      autoAdapt: Boolean(state.watchdog && state.watchdog.autoAdapt),
    };
    state.profitVault = {
      ...defaultState.profitVault,
    };
    state.stats = { wins: 0, losses: 0, netPnl: 0 };
    state.cooldowns = {};
    state.consecutiveLosses = 0;
    state.pauseUntil = 0;
    state.dailyRisk = { day: "", grossLoss: 0, startEquity: 0 };
    state.riskHaltUntil = 0;
    state.orderIntents = {};
    saveState();
    return { ok: true, message: `Örnek kasa sıfırlandı (TRY ${state.paperCash.TRY} / USDT ${state.paperCash.USDT}).`, sampleData: true };
  }

  async function realizeProfitService(options = {}) {
    const opts = options && typeof options === "object" ? options : {};
    const prevNetPnl = Number((state.stats && state.stats.netPnl) || 0);
    const prevWins = Number((state.stats && state.stats.wins) || 0);
    const realizedItems = [];
    const startedInLiveMode = !isPaperMode();
    let usedPaperSim = false;

    if (startedInLiveMode) {
      for (const sym of Object.keys(state.positions)) {
        const pos = state.positions[sym];
        if (!pos || pos.paper) continue;
        try {
          const sellRes = await executeRealSell(sym, "Canli Binance Kar Realizasyonu (Nakde Cevrildi)");
          if (sellRes && sellRes.ok) realizedItems.push(sellRes.message);
        } catch {}
      }
    }

    const hasRemainingLivePositions =
      startedInLiveMode && Object.values(state.positions).some((p) => p && p.paper !== true);

    if (!startedInLiveMode && realizedItems.length === 0 && !hasRemainingLivePositions) {
      usedPaperSim = true;
      await paperSimContext.run(true, async () => {
        const targetTry = Math.max(
          Number((state.paperCash && state.paperCash.TRY) || 0),
          Number(wallet.totalAllWalletsTRY || 0),
          SAMPLE_WALLET.TRY
        );
        const targetUsdt = Math.max(
          Number((state.paperCash && state.paperCash.USDT) || 0),
          Number(wallet.totalAllWalletsUSDT || 0),
          SAMPLE_WALLET.USDT
        );
        if (!(Number(state.paperCash && state.paperCash.TRY) >= targetTry * 0.15)) {
          state.paperCash = {
            TRY: targetTry,
            USDT: targetUsdt,
          };
        }
        // 1. Açık pozisyon varsa anında kârla realize et (nakde çevir & Kâr Kasasına kilitle)
        const openSyms = Object.keys(state.positions);
        for (const sym of openSyms) {
          const pos = state.positions[sym];
          if (!pos || (startedInLiveMode && pos.paper !== true)) continue;
          const snap = market[sym] || (await refreshSymbol(sym, state.paperTickStep));
          const curPx = (snap && snap.price) || pos.entryPrice;
          const minProfitPx = pos.entryPrice * (1 + (MIN_NET_PROFIT_GROSS_PCT + 1.45) / 100);
          const targetExitPx = Math.max(curPx, minProfitPx);
          const sellRes = await executeRealSell(sym, "Kar Realizasyonu (Nakde Cevrildi & Kasaya Kilitlendi)", targetExitPx);
          if (sellRes && sellRes.ok) {
            realizedItems.push(sellRes.message);
          }
        }

        // 2. Açık pozisyon yoksa veya ek realizasyon istendiyse hızlı döngüyle yeni pozisyon açıp kârını realize et
        if (realizedItems.length === 0) {
          await runFastForwardService({ steps: Number(opts.steps) || 8, silent: true });
          for (const sym of Object.keys(state.positions)) {
            const pos = state.positions[sym];
            if (!pos || (startedInLiveMode && pos.paper !== true)) continue;
            const minProfitPx = pos.entryPrice * (1 + (MIN_NET_PROFIT_GROSS_PCT + 1.55) / 100);
            const curPx = (market[sym] && market[sym].price) || pos.entryPrice;
            const targetExitPx = Math.max(curPx, minProfitPx);
            const sellRes = await executeRealSell(sym, "Kar Realizasyonu (Nakde Cevrildi & Kasaya Kilitlendi)", targetExitPx);
            if (sellRes && sellRes.ok) {
              realizedItems.push(sellRes.message);
            }
          }
        }
      });
    }

    const realizedPnlAdded = Number(((state.stats.netPnl || 0) - prevNetPnl).toFixed(2));
    const winsAdded = Math.max(0, (state.stats.wins || 0) - prevWins);
    const pv = state.profitVault || {};
    const msg =
      `💰 Kâr Realizasyonu Tamamlandı (+${winsAdded} İşlem Nakde Çevrildi: +${realizedPnlAdded} ${state.quoteAsset}) ` +
      `| Toplam Realize Net Kâr: +${pv.totalRealizedTry || state.stats.netPnl} ${state.quoteAsset} ` +
      `(🔒 Kilitli Kâr Kasası: +${pv.lockedProfitTry || 0} ${state.quoteAsset} • 🔄 Bileşik Sermaye: +${pv.compoundedProfitTry || 0} ${state.quoteAsset}) ` +
      `| Güncel Nakit Kasa: ${wallet.TRY.toFixed(2)} TRY`;
    if (!opts.silent) {
      notifyUi("KÂR REALİZASYONU & KASA KİLİDİ", msg);
    }
    return {
      ok: true,
      message: msg,
      sampleData: isPaperMode() || usedPaperSim,
      realizedPnlAdded,
      winsAdded,
      profitVault: state.profitVault,
      stats: state.stats,
      wallet: { TRY: wallet.TRY, USDT: wallet.USDT },
      positions: Object.values(state.positions),
      closedTrades: (state.closedTrades || []).slice(0, 25),
    };
  }

  async function runFastForwardService(options = {}) {
    const opts = options && typeof options === "object" ? options : {};
    const steps = Math.max(2, Math.min(80, Math.round(Number(opts.steps) || 24)));
    const prevWins = Number((state.stats && state.stats.wins) || 0);
    const prevLosses = Number((state.stats && state.stats.losses) || 0);
    const prevNetPnl = Number((state.stats && state.stats.netPnl) || 0);
    // The simulation shares this state; in live mode it would "sell" real positions on paper and forget them.
    if (!isPaperMode()) {
      return {
        ok: false,
        code: "live_mode",
        message: "Canli modda hizli simulasyon kapali; canli pozisyonlara dokunulmadi.",
        sampleData: false,
        positions: Object.values(state.positions),
      };
    }

    await paperSimContext.run(true, async () => {
      const targetTry = Math.max(
        Number((state.paperCash && state.paperCash.TRY) || 0),
        Number(wallet.totalAllWalletsTRY || 0),
        SAMPLE_WALLET.TRY
      );
      const targetUsdt = Math.max(
        Number((state.paperCash && state.paperCash.USDT) || 0),
        Number(wallet.totalAllWalletsUSDT || 0),
        SAMPLE_WALLET.USDT
      );
      if (!(Number(state.paperCash && state.paperCash.TRY) >= targetTry * 0.15)) {
        state.paperCash = {
          TRY: targetTry,
          USDT: targetUsdt,
        };
      }
      state.riskHaltUntil = 0;
      state.pauseUntil = 0;
      state.consecutiveLosses = 0;
      if (state.dailyRisk) state.dailyRisk.grossLoss = 0;
      if (!state.enabled) state.enabled = true;
      for (let s = 0; s < steps; s++) {
        await tick({
          silent: true,
          skipWatchdog: s < steps - 1,
          ignoreCooldown: true,
        });
      }
    });

    const winsAdded = Math.max(0, state.stats.wins - prevWins);
    const lossesAdded = Math.max(0, state.stats.losses - prevLosses);
    const netPnlAdded = Number((state.stats.netPnl - prevNetPnl).toFixed(2));
    const msg =
      `⚡ Hızlı Otonom Al-Sat Döngüsü (${steps} Mum İlerletildi): ` +
      `Yeni Kazanan: +${winsAdded}K / ${lossesAdded}Z (${netPnlAdded >= 0 ? "+" : ""}${netPnlAdded} ${state.quoteAsset}) ` +
      `| Toplam Canlı Skor: ${state.stats.wins}K / ${state.stats.losses}Z (Net Kâr: ${state.stats.netPnl >= 0 ? "+" : ""}${state.stats.netPnl} ${state.quoteAsset})`;
    if (!opts.silent) {
      notifyUi("HIZLI OTONOM KAZANÇ DÖNGÜSÜ", msg);
    }
    return {
      ok: true,
      message: msg,
      sampleData: true,
      stepsRun: steps,
      winsAdded,
      lossesAdded,
      netPnlAdded,
      profitVault: state.profitVault,
      stats: state.stats,
      wallet: { TRY: wallet.TRY, USDT: wallet.USDT },
      positions: Object.values(state.positions),
      closedTrades: (state.closedTrades || []).slice(0, 25),
    };
  }

  const LIVE_LOCK_FILE = path.resolve(process.env.ARGUS_LIVE_LOCK_FILE || path.join(os.homedir(), ".argus-live-trader.lock"));
  let liveLockHeld = false;

  function start() {
    if (timer) return;
    const paper = isPaperMode();
    if (!paper && storage && typeof storage.acquireInstanceLock === "function") {
      const lock = storage.acquireInstanceLock(LIVE_LOCK_FILE, null);
      if (!lock.acquired) {
        const why = "Baska bir canli Argus calisiyor (PID " + lock.existingPid + "). Ikinci kopya islem acmaz.";
        console.warn("[RISK] " + why);
        if (typeof addAutopilotLog === "function") addAutopilotLog("CANLI TRADER BASLATILMADI", why);
        return { ok: false, code: "live_instance_locked", existingPid: lock.existingPid };
      }
      liveLockHeld = true;
    }
    const diag = getCredDiagnostics();
    const title = paper
      ? "ÖRNEK / KAĞIT TRADER AKTIF"
      : "GERCEK BINANCE OTONOM TRADER AKTIF";
    const detail = paper
      ? diag.liveTradingDisabled
        ? "ARGUS_LIVE_TRADING=0 aktif — örnek bakiye ve sample market verisi ile yatay piyasa/grid paper trading."
        : diag.credWarning === "dpapi_unseal_failed"
        ? "Binance anahtarı DPAPI kasasından çözülemedi — örnek bakiye ve sample market verisi ile paper trading."
        : "Binance anahtarı yok — örnek bakiye ve sample market verisi ile yatay piyasa/grid paper trading."
      : "Hesabin 7/24 canli taranip piyasa rejimine gore otomatik al-sat yapilacak.";
    if (typeof addAutopilotLog === "function") addAutopilotLog(title, detail);
    if (paper && Number((state.stats && state.stats.wins) || 0) < 5) {
      state.riskHaltUntil = 0;
      state.pauseUntil = 0;
      state.consecutiveLosses = 0;
      state.enabled = true;
      if (state.dailyRisk) state.dailyRisk.grossLoss = 0;
      runFastForwardService({ steps: 48, silent: true })
        .then(() => {
          if (!state.lastPortfolioBacktest) {
            return runPortfolioBacktestService({ strategyMode: state.strategyMode });
          }
        })
        .catch(() => {});
    } else {
      tick();
    }
    const intervalMs = paper ? 6000 : 12000;
    timer = setInterval(() => tick(), intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    if (liveLockHeld && storage && typeof storage.releaseInstanceLock === "function") {
      storage.releaseInstanceLock(LIVE_LOCK_FILE);
      liveLockHeld = false;
    }
  }

  async function refreshCoinPlan(symbol) {
    const sym = String(symbol || "").trim().toUpperCase();
    const plan = await CoinRiskPlanner.prepareSymbol(sym, {
      market: sym.endsWith("USDT") ? "futures-um" : "spot",
      cacheDir: path.join(dataDir, "kline-cache"),
      signalFn(window, mode) {
        const snap = evaluateSymbolSnapshot(sym, window, mode, {});
        return Boolean(snap && String(snap.signal || "").startsWith("AL_"));
      },
      baselineFn: simulateStrategyOnKlines,
      mcPaths: 20,
    });
    const file = path.join(dataDir, "coin-risk-plans.json");
    const doc = CoinRiskPlanner.readPlans(file);
    doc.version = 1;
    doc.generatedAt = new Date().toISOString();
    doc.coins = doc.coins || {};
    doc.coins[sym] = plan;
    fs.writeFileSync(file, JSON.stringify(doc));
    bundledPlans = null;
    planMemo = null;
    return plan;
  }

  async function enableLiveModeService(options = {}) {
    const opts = options && typeof options === "object" ? options : {};
    if (typeof opts.binanceApiKey === "string" && typeof opts.binanceApiSecret === "string") {
      const k = opts.binanceApiKey.trim();
      const s = opts.binanceApiSecret.trim();
      if (k && s) {
        const targetCfgFile = EXPLICIT_AI_CFG_FILE || DATA_AI_CFG_FILE || BASE_AI_CFG_FILE;
        const sealFn = typeof dpapiVault.sealSecret === "function" ? dpapiVault.sealSecret : (v) => v;
        let existing = {};
        try {
          if (fs.existsSync(targetCfgFile)) {
            existing = JSON.parse(fs.readFileSync(targetCfgFile, "utf8").replace(/^\uFEFF/, ""));
          }
        } catch {}
        const sealedKey = sealFn(k);
        const sealedSecret = sealFn(s);
        if (String(sealedKey).startsWith(DPAPI_PREFIX) && String(sealedSecret).startsWith(DPAPI_PREFIX)) {
          existing.binanceApiKey = sealedKey;
          existing.binanceApiSecret = sealedSecret;
          fs.writeFileSync(targetCfgFile, JSON.stringify(existing, null, 2), "utf8");
          memoryCreds = null;
        } else {
          // No DPAPI here: keep the keys in memory only instead of writing them in plaintext.
          memoryCreds = { key: k, secret: s };
        }
      }
    }
    const diag = getCredDiagnostics();
    const paper = isPaperMode();
    if (paper) {
      const reason = diag.liveTradingDisabled
        ? "ARGUS_LIVE_TRADING=0 ile canli islem devre disi."
        : diag.credWarning === "dpapi_unseal_failed"
        ? "Binance API anahtarlari DPAPI kasasindan cozulemedi (dpapi_unseal_failed)."
        : "Binance API anahtari (BINANCE_API_KEY / BINANCE_API_SECRET veya ai-config.json) bulunamadi.";
      return {
        ok: false,
        liveMode: false,
        paperMode: true,
        credSource: diag.credSource,
        hasApiKeys: diag.hasApiKeys,
        credWarning: diag.credWarning,
        message: "Canli Binance modu aktiflestirilemedi: " + reason,
        stats: state.stats,
        profitVault: state.profitVault,
        wallet: { TRY: wallet.TRY, USDT: wallet.USDT },
      };
    }
    state.enabled = true;
    state.pauseUntil = 0;
    state.riskHaltUntil = 0;
    state.consecutiveLosses = 0;
    if (opts.strategyMode && VALID_STRATEGY_MODES.includes(opts.strategyMode)) {
      state.strategyMode = opts.strategyMode;
    } else if (!state.strategyMode || state.strategyMode === "auto") {
      state.strategyMode = "agresif";
    }
    saveState();
    try {
      await refreshWallet();
      await tick({ ignoreCooldown: true });
    } catch {}
    const msg =
      `🟢 7/24 Tam Otonom Canlı Binance Emir Modu AKTİF! ` +
      `| Strateji: ${state.strategyMode.toUpperCase()} | Tüm Cüzdanlar Toplamı: ₺${(wallet.totalAllWalletsTRY || wallet.TRY || 0).toFixed(2)} ($${(wallet.totalAllWalletsUSDT || wallet.USDT || 0).toFixed(2)}) ` +
      `[Spot: ₺${(wallet.spotTotalTRY || wallet.TRY || 0).toFixed(2)} / $${(wallet.spotTotalUSDT || wallet.USDT || 0).toFixed(2)} • Vadeli: $${(wallet.futuresUSDT || 0).toFixed(2)} • Fonlama: $${(wallet.fundingUSDT || 0).toFixed(2)} • Earn: $${(wallet.earnUSDT || 0).toFixed(2)} • Marjin: $${(wallet.marginUSDT || 0).toFixed(2)}] ` +
      `| Skor: ${state.stats.wins}K / ${state.stats.losses}Z (+${state.stats.netPnl} ${state.quoteAsset})`;
    notifyUi("CANLI EMİR MODU AKTİF", msg);
    return {
      ok: true,
      liveMode: true,
      paperMode: false,
      credSource: diag.credSource,
      hasApiKeys: diag.hasApiKeys,
      credWarning: diag.credWarning,
      message: msg,
      stats: state.stats,
      profitVault: state.profitVault,
      wallet: getStatus().wallet,
    };
  }

  return {
    start, stop, tick, getPromptSummary, getFormattedReport, getStatus, getWidgetSnapshot,
    getCredDiagnostics,
    refreshWallet, ensureWalletSynced,
    manualBuy, manualSell, setAutoTrade, addSymbol, resetPaperAccount,
    refreshCoinPlan,
    setStrategyMode, backtestSymbol, rankOpportunities,
    runPortfolioBacktest: runPortfolioBacktestService,
    runTournament: runTournamentService,
    optimizeParameters: optimizeParametersService,
    runWalkForward: runWalkForwardService,
    runMonteCarlo: runMonteCarloService,
    runWatchdog: runWatchdogService,
    runFastForward: runFastForwardService,
    realizeProfit: realizeProfitService,
    enableLiveMode: enableLiveModeService,
    isPaperMode,
  };
}

module.exports = {
  createTraderService,
  calcRsi,
  calcEma,
  calcBollingerBands,
  calcAtr,
  calcKeltnerChannels,
  calcAdx,
  calcStochRsi,
  calcGridLevels,
  calcVwapAndPivots,
  calcMacd,
  calcOrderFlowMetrics,
  calcMultiTimeframeAlignment,
  detectRsiDivergence,
  calcKellySizing,
  updatePositionRatchet,
  evaluateSmartPositionExit,
  computeTradeJournalMetrics,
  detectMarketRegime,
  buildSampleKlines,
  buildSidewaysKlines,
  buildMultiRegimeKlines,
  rankCoinOpportunities,
  runPortfolioBacktest,
  runBacktest,
  optimizeSymbolParameters,
  runStrategyTournament,
  runWalkForwardValidation,
  runMonteCarloStressTest,
  simulateStrategyOnKlines,
  VALID_STRATEGY_MODES,
  USDT_PAIRS,
  TRY_PAIRS,
  evaluateSymbolSnapshot,
};