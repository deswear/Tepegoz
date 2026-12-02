"use strict";

// Observation only: nothing in this module reads or places orders, and no trading
// decision uses its output. It measures real taker flow from Binance USDⓈ-M public
// data so the idea can be tested later (see futures-bot/RESEARCH.md, order-flow plan).

const fs = require("fs");
const path = require("path");

const FAPI_BASE = "https://fapi.binance.com";
const SYMBOL_RE = /^[A-Z0-9]{2,20}$/;

function summarizeAggTrades(trades) {
  let buyQty = 0;
  let sellQty = 0;
  let buyQuote = 0;
  let sellQuote = 0;
  let cvd = 0;
  let cvdMin = 0;
  let cvdMax = 0;
  let first = null;
  let last = null;
  for (const t of Array.isArray(trades) ? trades : []) {
    const qty = Number(t.q);
    const px = Number(t.p);
    if (!(qty > 0) || !(px > 0)) continue;
    // m=true: the buyer was the maker, so the aggressor (taker) sold.
    if (t.m) {
      sellQty += qty;
      sellQuote += qty * px;
      cvd -= qty;
    } else {
      buyQty += qty;
      buyQuote += qty * px;
      cvd += qty;
    }
    cvdMin = Math.min(cvdMin, cvd);
    cvdMax = Math.max(cvdMax, cvd);
    const ts = Number(t.T);
    if (Number.isFinite(ts)) {
      if (first === null || ts < first) first = ts;
      if (last === null || ts > last) last = ts;
    }
  }
  const total = buyQty + sellQty;
  return {
    trades: Array.isArray(trades) ? trades.length : 0,
    takerBuyQty: Number(buyQty.toFixed(8)),
    takerSellQty: Number(sellQty.toFixed(8)),
    takerBuyQuote: Number(buyQuote.toFixed(2)),
    takerSellQuote: Number(sellQuote.toFixed(2)),
    deltaQty: Number((buyQty - sellQty).toFixed(8)),
    deltaPct: total > 0 ? Number((((buyQty - sellQty) / total) * 100).toFixed(2)) : 0,
    cvdRangeQty: Number((cvdMax - cvdMin).toFixed(8)),
    firstTradeTime: first,
    lastTradeTime: last,
  };
}

function bookImbalance(depth, bandPct = 0.5) {
  const bids = (depth && Array.isArray(depth.bids) ? depth.bids : []).map(([p, q]) => [Number(p), Number(q)]);
  const asks = (depth && Array.isArray(depth.asks) ? depth.asks : []).map(([p, q]) => [Number(p), Number(q)]);
  if (!bids.length || !asks.length) return null;
  const mid = (bids[0][0] + asks[0][0]) / 2;
  if (!(mid > 0)) return null;
  const lo = mid * (1 - bandPct / 100);
  const hi = mid * (1 + bandPct / 100);
  const bidQty = bids.filter(([p]) => p >= lo).reduce((a, [, q]) => a + q, 0);
  const askQty = asks.filter(([p]) => p <= hi).reduce((a, [, q]) => a + q, 0);
  const total = bidQty + askQty;
  return {
    mid: Number(mid.toFixed(8)),
    spreadBps: Number((((asks[0][0] - bids[0][0]) / mid) * 10000).toFixed(3)),
    bandPct,
    bidQty: Number(bidQty.toFixed(8)),
    askQty: Number(askQty.toFixed(8)),
    imbalancePct: total > 0 ? Number((((bidQty - askQty) / total) * 100).toFixed(2)) : 0,
    eventTime: Number(depth.E) || null,
  };
}

function createOrderFlowObserver({ dataDir, fetchImpl, now } = {}) {
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  const clock = now || (() => Date.now());
  let timer = null;

  async function getJson(ep) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try {
      const r = await doFetch(FAPI_BASE + ep, { signal: ctrl.signal });
      if (!r.ok) throw Object.assign(new Error("HTTP " + r.status), { status: r.status });
      return await r.json();
    } finally {
      clearTimeout(t);
    }
  }

  async function observe(symbol) {
    const sym = String(symbol || "").toUpperCase();
    if (!SYMBOL_RE.test(sym)) return { ok: false, message: "Gecersiz sembol." };
    const [trades, depth] = await Promise.all([
      getJson("/fapi/v1/aggTrades?symbol=" + sym + "&limit=1000"),
      getJson("/fapi/v1/depth?symbol=" + sym + "&limit=100"),
    ]);
    return {
      ok: true,
      observationOnly: true,
      symbol: sym,
      receivedAt: clock(),
      flow: summarizeAggTrades(trades),
      book: bookImbalance(depth, 0.5),
    };
  }

  function record(obs) {
    if (!dataDir || !obs || !obs.ok) return;
    const dir = path.join(dataDir, "order-flow");
    fs.mkdirSync(dir, { recursive: true });
    const day = new Date(obs.receivedAt).toISOString().slice(0, 10);
    fs.appendFileSync(path.join(dir, obs.symbol + "-" + day + ".jsonl"), JSON.stringify(obs) + "\n");
  }

  async function observeAndRecord(symbol) {
    const obs = await observe(symbol);
    record(obs);
    return obs;
  }

  function startRecording(symbols, intervalMs = 60000) {
    if (timer) return false;
    const list = (symbols || []).map((s) => String(s).toUpperCase()).filter((s) => SYMBOL_RE.test(s));
    if (!list.length) return false;
    const run = () => {
      for (const s of list) {
        observeAndRecord(s).catch((err) => {
          console.warn("[ORDERFLOW] gozlem alinamadi " + s + " " + ((err && err.status) || (err && err.name) || "hata"));
        });
      }
    };
    run();
    timer = setInterval(run, Math.max(15000, Number(intervalMs) || 60000));
    timer.unref?.();
    return true;
  }

  function stopRecording() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { observe, observeAndRecord, startRecording, stopRecording };
}

module.exports = { createOrderFlowObserver, summarizeAggTrades, bookImbalance };
