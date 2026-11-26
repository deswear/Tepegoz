const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const API_BASES = ["https://api.binance.com", "https://api1.binance.com"];
const USDT_PAIRS = ["SOLUSDT", "XRPUSDT", "DOGEUSDT", "ADAUSDT", "PAXGUSDT"];
const TRY_PAIRS = ["DOGETRY", "XRPTRY", "TRXTRY", "ADATRY", "SOLTRY"];
// 2026-11-24 düzeltmesi: RSI dip alımları trend karşıtı çalışıp zarar ettirdi, kapatıldı.
const DIP_ENTRIES_ENABLED = false;
// Binance spot standart komisyonu (%0,1); gerçek kâr/zarar buna göre düşülür.
const TRADE_FEE = 0.001;
// Tek işlemde kullanılabilecek nakdin üst sınırı; bir stop tüm bakiyeyi götürmesin.
const MAX_CASH_FRACTION = 0.5;

// Anahtarsız / örnek mod: sabit başlangıç bakiyesi ve sentetik mumlar.
const SAMPLE_WALLET = { TRY: 5000, USDT: 250 };
const SAMPLE_BASE_PRICES = {
  SOLUSDT: 145.2,
  XRPUSDT: 0.62,
  DOGEUSDT: 0.14,
  ADAUSDT: 0.55,
  PAXGUSDT: 2650,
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
  if (!closes || closes.length < period) return closes ? closes[closes.length - 1] : 0;
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const k = 2 / (period + 1);
  for (let i = period; i < closes.length; i++) ema = closes[i] * k + ema * (1 - k);
  return ema;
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

function buildSampleKlines(symbol, limit = 55) {
  const base = SAMPLE_BASE_PRICES[symbol] || 10;
  const rows = [];
  let price = base * 0.97;
  const now = Date.now();
  for (let i = 0; i < limit; i++) {
    const drift = Math.sin(i / 7) * 0.008 + (i / limit) * 0.02;
    const open = price;
    const close = base * (1 + drift + Math.sin(i / 3) * 0.004);
    const high = Math.max(open, close) * 1.002;
    const low = Math.min(open, close) * 0.998;
    const vol = 1000 + i * 12 + (i % 5) * 80;
    rows.push([now - (limit - i) * 180000, String(open), String(high), String(low), String(close), String(vol)]);
    price = close;
  }
  return rows;
}

function createTraderService({ dataDir, storage, eventBus, speechQueue, addAutopilotLog }) {
  const PORTFOLIO_FILE = path.join(dataDir, "live-trader-state.json");
  const AI_CFG_FILE = path.join(dataDir, "ai-config.json");

  const defaultState = {
    enabled: true,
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
  };

  let state = Object.assign({}, defaultState, storage.readJson(PORTFOLIO_FILE, defaultState));
  if (!state.positions || typeof state.positions !== "object") state.positions = {};
  if (!state.stats) state.stats = { wins: 0, losses: 0, netPnl: 0 };
  if (!state.cooldowns) state.cooldowns = {};
  if (!state.paperCash || typeof state.paperCash !== "object") state.paperCash = { ...SAMPLE_WALLET };

  const market = {};
  const rulesCache = {};
  let wallet = { TRY: 0, USDT: 0, nonZeroText: "Yok", raw: [] };
  let timeOffset = 0;
  let timeSyncedAt = 0;
  let timer = null;
  let busy = false;
  let usingSampleMarket = false;

  function getCreds() {
    // Sunucuda anahtarlar ortam değişkeninden gelir; yerelde ai-config.json kullanılır.
    if (process.env.BINANCE_API_KEY && process.env.BINANCE_API_SECRET) {
      return { key: process.env.BINANCE_API_KEY.trim(), secret: process.env.BINANCE_API_SECRET.trim() };
    }
    try {
      const c = JSON.parse(fs.readFileSync(AI_CFG_FILE, "utf8").replace(/^\uFEFF/, ""));
      return { key: (c.binanceApiKey || "").trim(), secret: (c.binanceApiSecret || "").trim() };
    } catch {
      return { key: "", secret: "" };
    }
  }

  function isPaperMode() {
    const creds = getCreds();
    return !(creds.key && creds.secret);
  }

  function saveState() {
    storage.writeJsonQueued(PORTFOLIO_FILE, state).catch(() => {});
  }

  function notifyUi(title, detail, speakText) {
    addAutopilotLog(title, detail);
    eventBus.broadcast("proactive_nudge", {
      id: "live_" + Date.now(),
      time: new Date().toLocaleTimeString("tr-TR"),
      message: title + ": " + detail
    });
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

  async function signedFetch(method, ep, params) {
    const creds = getCreds();
    if (!creds.key || !creds.secret) throw new Error("Binance API anahtari eksik.");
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
      const res = await fetch(API_BASES[0] + ep + "?" + qs + "&signature=" + sig, {
        method,
        headers: { "X-MBX-APIKEY": creds.key },
        signal: ctrl.signal
      });
      const data = await res.json();
      if (!res.ok) throw new Error((data && data.msg) || ("HTTP " + res.status));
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

  async function refreshWallet() {
    if (isPaperMode()) {
      wallet.TRY = Number(state.paperCash.TRY || 0);
      wallet.USDT = Number(state.paperCash.USDT || 0);
      const nz = [];
      if (wallet.TRY > 0) nz.push("TRY:" + wallet.TRY.toFixed(2));
      if (wallet.USDT > 0) nz.push("USDT:" + wallet.USDT.toFixed(2));
      for (const pos of Object.values(state.positions)) {
        nz.push(pos.baseAsset + ":" + Number(pos.qty || 0).toFixed(4));
      }
      wallet.raw = nz.map((line) => {
        const [asset, free] = line.split(":");
        return { asset, free: String(free), locked: "0" };
      });
      wallet.nonZeroText = nz.length ? nz.join(", ") + " [ÖRNEK VERİ]" : "Örnek bakiye 0";
      if (wallet.USDT >= 5.2) state.quoteAsset = "USDT";
      else if (wallet.TRY >= 10.5) state.quoteAsset = "TRY";
      return wallet;
    }
    const acc = await signedFetch("GET", "/api/v3/account");
    const bals = acc.balances || [];
    const getFree = (a) => Number((bals.find((x) => x.asset === a) || {}).free || 0);
    wallet.TRY = getFree("TRY");
    wallet.USDT = getFree("USDT");
    wallet.raw = bals;
    const nz = bals.filter((b) => Number(b.free) + Number(b.locked) > 0).map((b) => b.asset + ":" + Number(b.free));
    wallet.nonZeroText = nz.length ? nz.join(", ") : "Bakiye 0";
    if (wallet.USDT >= 5.2) state.quoteAsset = "USDT";
    else if (wallet.TRY >= 10.5) state.quoteAsset = "TRY";
    return wallet;
  }

  function getActiveWatchlist() {
    const base = state.quoteAsset === "USDT" ? USDT_PAIRS : TRY_PAIRS;
    return Array.from(new Set([].concat(base, state.customSymbols || [], Object.keys(state.positions))));
  }

  async function refreshSymbol(symbol) {
    let rows = await publicFetch("/api/v3/klines?symbol=" + symbol + "&interval=3m&limit=55");
    if (!Array.isArray(rows) || rows.length < 25) {
      rows = buildSampleKlines(symbol, 55);
      usingSampleMarket = true;
    }
    const closes = rows.map((r) => Number(r[4]));
    const opens = rows.map((r) => Number(r[1]));
    const vols = rows.map((r) => Number(r[5]));
    const last = rows.length - 1;
    const price = closes[last];
    const rsi = calcRsi(closes, 14);
    const ema9 = calcEma(closes, 9);
    const ema21 = calcEma(closes, 21);
    const avgVol = vols.slice(-22, -2).reduce((a, b) => a + b, 0) / 20 || 1;
    const volRatio = Number((Math.max(vols[last], vols[last - 1]) / avgVol).toFixed(2));
    const green = closes[last] > opens[last];

    let signal = "BEKLE";
    if (DIP_ENTRIES_ENABLED && rsi <= 39 && green) signal = "AL_DIP";
    else if (ema9 > ema21 && rsi >= 45 && rsi <= 63 && volRatio >= 1.15 && green) signal = "AL_TREND";
    else if (rsi >= 72) signal = "ZIRVE";

    const snap = { symbol, price, rsi, trend: ema9 > ema21 ? "YUKARI" : "ASAGI", volRatio, signal, sample: usingSampleMarket || isPaperMode() };
    market[symbol] = snap;
    return snap;
  }

  async function executeRealBuy(symbol, quoteAmount, reason) {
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

    if (isPaperMode()) {
      const snap = market[symbol] || (await refreshSymbol(symbol));
      avgPrice = (snap && snap.price) || SAMPLE_BASE_PRICES[symbol] || 1;
      execQty = spend / avgPrice;
      spentQuote = spend;
      const cashKey = rule.quoteAsset;
      if (Number(state.paperCash[cashKey] || 0) < spend) {
        return { ok: false, message: "Örnek kasada yetersiz " + cashKey };
      }
      state.paperCash[cashKey] = Number((state.paperCash[cashKey] - spend).toFixed(2));
    } else {
      const order = await signedFetch("POST", "/api/v3/order", {
        symbol, side: "BUY", type: "MARKET", quoteOrderQty: spend.toFixed(2)
      });
      execQty = Number(order.executedQty || 0);
      spentQuote = Number(order.cummulativeQuoteQty || spend);
      avgPrice = execQty > 0 ? spentQuote / execQty : ((market[symbol] && market[symbol].price) || 0);
    }

    state.positions[symbol] = {
      symbol, baseAsset: rule.baseAsset, quoteAsset: rule.quoteAsset,
      entryPrice: avgPrice, highestPrice: avgPrice, qty: execQty, spentQuote, reason,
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

  async function executeRealSell(symbol, reason) {
    const pos = state.positions[symbol];
    if (!pos) return { ok: false, message: symbol + " acik pozisyon yok." };
    const rule = await getSymbolRules(symbol);
    if (!rule) return { ok: false, message: symbol + " borsa kurallari alinamadi, satis yapilmadi." };

    let receivedQuote;
    let execQty;
    let exitPrice;

    if (isPaperMode()) {
      const snap = market[symbol] || (await refreshSymbol(symbol));
      exitPrice = (snap && snap.price) || pos.entryPrice;
      execQty = Number(pos.qty || 0);
      receivedQuote = exitPrice * execQty;
      state.paperCash[pos.quoteAsset] = Number((Number(state.paperCash[pos.quoteAsset] || 0) + receivedQuote * (1 - TRADE_FEE)).toFixed(2));
    } else {
      await refreshWallet();
      const balObj = (wallet.raw || []).find((b) => b.asset === rule.baseAsset);
      const freeBase = Number((balObj && balObj.free) || 0);
      const rawSellQty = Math.min(pos.qty, freeBase) > 0 ? Math.min(pos.qty, freeBase) : freeBase;
      const qtyStr = roundStepDown(rawSellQty, rule.stepSize);

      if (Number(qtyStr) <= 0 || Number(qtyStr) < rule.minQty) {
        delete state.positions[symbol];
        saveState();
        return { ok: false, message: symbol + " satilabilir adet kalmamis, kayit temizlendi." };
      }
      const order = await signedFetch("POST", "/api/v3/order", {
        symbol, side: "SELL", type: "MARKET", quantity: qtyStr
      });
      receivedQuote = Number(order.cummulativeQuoteQty || 0);
      execQty = Number(order.executedQty || Number(qtyStr));
      exitPrice = execQty > 0 ? receivedQuote / execQty : ((market[symbol] && market[symbol].price) || pos.entryPrice);
    }

    const pnl = Number((receivedQuote * (1 - TRADE_FEE) - pos.spentQuote).toFixed(2));
    const pnlPct = Number(((pnl / pos.spentQuote) * 100).toFixed(2));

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
    state.cooldowns[symbol] = Date.now() + 240000;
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
      let r = await publicFetch("/api/v3/klines?symbol=BTCUSDT&interval=15m&limit=60");
      if (!Array.isArray(r) || r.length < 52) r = buildSampleKlines("BTCUSDT", 60);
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

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      await refreshWallet();
      const symbols = getActiveWatchlist();
      for (const sym of symbols) {
        try {
          let snap = await refreshSymbol(sym);
          // Acik pozisyonda kline cekilemezse son bilinen fiyatla stop/kar kontrolu surer
          if (!snap && state.positions[sym] && market[sym]) {
            snap = market[sym];
            console.warn("[Canli Trader Uyari] " + sym + " icin guncel mum alinamadi, son fiyat kullaniliyor.");
          }
          if (!snap) continue;
          const pos = state.positions[sym];
          if (pos) {
            if (snap.price > (pos.highestPrice || 0)) pos.highestPrice = snap.price;
            const movePct = ((snap.price - pos.entryPrice) / pos.entryPrice) * 100;
            const peakPct = ((pos.highestPrice - pos.entryPrice) / pos.entryPrice) * 100;
            if (movePct >= state.takeProfitPct) await executeRealSell(sym, "Otonom Hedef Kar (TP)");
            else if (peakPct >= 0.95 && peakPct - movePct >= 0.35) await executeRealSell(sym, "Iz Suren Kar Kilidi");
            else if (snap.rsi >= 72 && movePct >= 0.5) await executeRealSell(sym, "RSI Zirve Satisi");
            else if (movePct <= -state.stopLossPct) await executeRealSell(sym, "Otonom Zarar Kes (SL)");
            continue;
          }
          if (!state.enabled || Date.now() < (state.pauseUntil || 0)) continue;
          if (state.cooldowns[sym] && Date.now() < state.cooldowns[sym]) continue;
          if (Object.keys(state.positions).length >= 1) continue;
          if (state.quoteAsset === "USDT" && sym !== (state.focusSymbol || "SOLUSDT")) continue;

          const symQuote = sym.endsWith("TRY") ? "TRY" : "USDT";
          if (symQuote !== state.quoteAsset) continue;
          const freeCash = symQuote === "TRY" ? wallet.TRY : wallet.USDT;
          const minReq = symQuote === "TRY" ? 11 : 5.2;
          if (freeCash < minReq) continue;

          const budget = freeCash * MAX_CASH_FRACTION;
          if (snap.signal === "AL_DIP" || snap.signal === "AL_TREND") {
            const b = await isBtcSafe();
            if (!b.safe) { console.log("[BTC KILIDI] " + sym + " iptal -> " + b.reason); continue; }
          }
          if (snap.signal === "AL_DIP") await executeRealBuy(sym, budget, "Otonom RSI Dip (" + snap.rsi + ")");
          else if (snap.signal === "AL_TREND") await executeRealBuy(sym, budget, "Otonom Trend+Hacim x" + snap.volRatio);
        } catch (symErr) {
          // Bir paritedeki hata diger paritelerin (ozellikle stop-loss) islemesini engellemesin
          console.error("[Canli Trader Uyari] " + sym + ":", symErr.message);
        }
      }
      const brief = symbols.slice(0, 4).map((s) => {
        const m = market[s];
        return m ? s + ":" + fmtPrice(m.price) + "(RSI:" + m.rsi + ")" : s + ":...";
      }).join(" | ");
      const mode = isPaperMode() ? "ORNEK/PAPER" : "CANLI";
      console.log("[" + mode + " BINANCE " + new Date().toLocaleTimeString("tr-TR") + "] Varliklar: (" + wallet.nonZeroText + ") | " + brief);
    } catch (err) {
      console.error("[Canli Trader Uyari]:", err.message);
    } finally {
      busy = false;
    }
  }

  function getPromptSummary() {
    const posArr = Object.values(state.positions).map((p) => {
      const cur = (market[p.symbol] && market[p.symbol].price) || p.entryPrice;
      const pct = (((cur - p.entryPrice) / p.entryPrice) * 100).toFixed(2);
      return p.symbol + "(" + p.spentQuote.toFixed(1) + " " + p.quoteAsset + ", " + (pct >= 0 ? "+" : "") + pct + "%)";
    });
    const mkt = getActiveWatchlist().slice(0, 5).map((s) => {
      const m = market[s];
      return m ? s + ":" + fmtPrice(m.price) + "(RSI:" + m.rsi + ")" : s + ":yukleniyor";
    }).join(", ");
    const modeLine = isPaperMode()
      ? "ÖRNEK / KAĞIT MOD (Binance anahtarı yok — sample data)"
      : "GERCEK BINANCE GLOBAL BAGLI";
    return modeLine + " | OtonomMod:" + (state.enabled ? "AKTIF" : "DURAKLATILDI") +
      " | SpotCuzdanVarliklari:[" + wallet.nonZeroText + "] (Nakit TRY:" + wallet.TRY.toFixed(2) + ", USDT:$" + wallet.USDT.toFixed(2) + ")" +
      " | Skor:" + state.stats.wins + "K/" + state.stats.losses + "Z" +
      " | AcikPozisyon:" + (posArr.length ? posArr.join(", ") : "Pusuda sinyal bekliyor") +
      " | CanliPiyasa:" + mkt;
  }

  function getFormattedReport() {
    const s = getPromptSummary();
    notifyUi(isPaperMode() ? "ÖRNEK TRADER RAPORU" : "GERCEK BINANCE RAPORU", s);
    return s;
  }

  function getStatus() {
    return {
      ok: true,
      paperMode: isPaperMode(),
      sampleData: isPaperMode() || usingSampleMarket,
      enabled: Boolean(state.enabled),
      quoteAsset: state.quoteAsset,
      wallet: { TRY: wallet.TRY, USDT: wallet.USDT, nonZeroText: wallet.nonZeroText },
      positions: Object.values(state.positions),
      stats: state.stats,
      market: getActiveWatchlist().slice(0, 8).map((s) => market[s] || { symbol: s, price: null }),
      summary: getPromptSummary(),
    };
  }

  async function manualBuy(rawSym, amount) {
    let sym = String(rawSym || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!sym.endsWith("TRY") && !sym.endsWith("USDT")) sym += state.quoteAsset;
    await refreshWallet();
    const free = sym.endsWith("TRY") ? wallet.TRY : wallet.USDT;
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
    const msg = state.enabled
      ? (isPaperMode() ? "Örnek (paper) otonom trader AKTIF." : "7/24 Tam Otonom Gercek Binance Trader AKTIF.")
      : "Otonom Trader DURAKLATILDI.";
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

  function resetPaperAccount() {
    if (!isPaperMode()) {
      return { ok: false, message: "Gercek Binance modunda kasa sifirlanamaz." };
    }
    state.paperCash = { ...SAMPLE_WALLET };
    state.positions = {};
    state.stats = { wins: 0, losses: 0, netPnl: 0 };
    state.cooldowns = {};
    state.consecutiveLosses = 0;
    state.pauseUntil = 0;
    saveState();
    return { ok: true, message: "Örnek kasa sıfırlandı (TRY 5000 / USDT 250).", sampleData: true };
  }

  function start() {
    if (timer) return;
    const title = isPaperMode()
      ? "ÖRNEK / KAĞIT TRADER AKTIF"
      : "GERCEK BINANCE OTONOM TRADER AKTIF";
    const detail = isPaperMode()
      ? "Binance anahtarı yok — örnek bakiye ve sample market verisi ile paper trading."
      : "Hesabin 7/24 canli taranip sinyal geldiginde otomatik al-sat yapilacak.";
    addAutopilotLog(title, detail);
    tick();
    timer = setInterval(() => tick(), 20000);
    timer.unref?.();
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  return {
    start, stop, tick, getPromptSummary, getFormattedReport, getStatus,
    manualBuy, manualSell, setAutoTrade, addSymbol, resetPaperAccount,
    isPaperMode,
  };
}

module.exports = { createTraderService, calcRsi, calcEma, buildSampleKlines };