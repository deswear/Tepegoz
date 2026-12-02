// Reproduces the trend-strategy selection. Data: monthly 1h spot zips from
// https://data.binance.vision/data/spot/monthly/klines/<SYM>/1h/<SYM>-1h-YYYY-MM.zip (2021-01..2026-10)
// for the 8 coins below, all in one folder. Usage: node scripts/trend-research.js <folder>
"use strict";
const fs = require("fs"), path = require("path");
const { CoinRiskPlanner } = require("../src/services/coin-risk-planner");
const DATA = process.argv[2];
const COST = 0.0015;
const COINS = ["BTCUSDT","ETHUSDT","SOLUSDT","XRPUSDT","DOGEUSDT","ADAUSDT","BNBUSDT","LTCUSDT"];
const SPLIT = Date.UTC(2024, 6, 1); // OOS starts 2024-07-01, untouched during selection

function load(sym) {
  const bars = [];
  for (const f of fs.readdirSync(DATA).filter(f => f.startsWith(sym + "-1h-")).sort())
    for (const b of CoinRiskPlanner.parseKlineCsv(CoinRiskPlanner.unzipFirst(fs.readFileSync(path.join(DATA, f))))) { if (b[0] > 1e14) b[0] = Math.floor(b[0] / 1000); bars.push(b); }
  return CoinRiskPlanner.mergeBars([bars]);
}
function agg(bars, n) {
  const m = new Map();
  for (const b of bars) { const k = Math.floor(b[0] / (n * 3600e3)) * n * 3600e3; const c = m.get(k); if (!c) m.set(k, [k, b[1], b[2], b[3], b[4]]); else { c[2] = Math.max(c[2], b[2]); c[3] = Math.min(c[3], b[3]); c[4] = b[4]; } }
  return m;
}
function ema(xs, p) { const k = 2 / (p + 1); const o = new Array(xs.length); let e = xs[0]; for (let i = 0; i < xs.length; i++) { e = xs[i] * k + e * (1 - k); o[i] = e; } return o; }

const raw = Object.fromEntries(COINS.map(c => [c, load(c)]));
const prepared = {};
function prep(tf) {
  if (prepared[tf]) return prepared[tf];
  const maps = COINS.map(c => agg(raw[c], tf));
  const times = [...maps[0].keys()].filter(t => maps.every(m => m.has(t))).sort((a, b) => a - b);
  const series = maps.map(m => times.map(t => m.get(t)));
  return (prepared[tf] = { times, series });
}

function run(cfg, from, to) {
  const { times, series } = prep(cfg.tf);
  const perDay = 24 / cfg.tf;
  const btcC = series[0].map(b => b[4]);
  const reg = cfg.regime ? ema(btcC, cfg.regime * perDay) : null;
  const sleeves = series.map((bars) => {
    const c = bars.map(b => b[4]); const f = ema(c, cfg.fast), s = ema(c, cfg.slow);
    return bars.map((_, i) => {
      if (i < cfg.slow) return 0;
      let on = cfg.mode === "cross" ? f[i] > s[i] : c[i] > s[i] && f[i] > s[i];
      if (reg && !(btcC[i] > reg[i])) on = false;
      return on ? 1 : 0;
    });
  });
  const n = COINS.length; const eq = new Array(n).fill(1 / n); const held = new Array(n).fill(0);
  const curve = []; let trades = 0, exposure = 0, bars = 0;
  for (let i = 1; i < times.length; i++) {
    if (times[i] < from || times[i] >= to) continue;
    for (let k = 0; k < n; k++) {
      const want = sleeves[k][i - 1];
      if (want !== held[k]) { eq[k] *= 1 - COST; held[k] = want; if (want) trades++; }
      if (held[k]) eq[k] *= series[k][i][4] / series[k][i][1];
      exposure += held[k] / n;
    }
    bars++; curve.push(eq.reduce((a, b) => a + b, 0));
  }
  return stats(curve, cfg.tf, { trades, exposure: exposure / Math.max(1, bars) });
}
function bh(tf, from, to, coins) {
  const { times, series } = prep(tf); const idx = coins.map(c => COINS.indexOf(c)); const curve = [];
  let first = null;
  for (let i = 0; i < times.length; i++) { if (times[i] < from || times[i] >= to) continue; if (!first) first = idx.map(k => series[k][i][1]); curve.push(idx.reduce((a, k, j) => a + series[k][i][4] / first[j] / idx.length, 0)); }
  return stats(curve, tf, {});
}
function stats(curve, tf, extra) {
  const rets = []; let prev = curve[0] ? 1 : 1, peak = 1, mdd = 0;
  for (const v of curve) { rets.push(v / prev - 1); prev = v; peak = Math.max(peak, v); mdd = Math.max(mdd, 1 - v / peak); }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length; const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
  const perYear = 365 * 24 / tf; const years = rets.length / perYear; const total = curve[curve.length - 1] - 1;
  return { total, cagr: Math.pow(1 + total, 1 / years) - 1, mdd, sharpe: sd > 0 ? mean / sd * Math.sqrt(perYear) : 0, ...extra };
}

const grid = [];
for (const tf of [4, 24]) for (const fast of [10, 20, 30, 50]) for (const slow of [50, 100, 150, 200]) if (fast < slow)
  for (const regime of [0, 100, 200]) for (const mode of ["cross", "above"]) grid.push({ tf, fast, slow, regime, mode });

const START = Date.UTC(2021, 0, 1), END = Date.UTC(2026, 10, 1);
const results = grid.map(cfg => ({ cfg, is: run(cfg, START, SPLIT) }));
results.sort((a, b) => b.is.sharpe - a.is.sharpe);
const f = x => (x * 100).toFixed(0).padStart(5) + "%";
const show = (label, s) => `${label} Sharpe ${s.sharpe.toFixed(2).padStart(5)} getiri ${f(s.total)} yıllık ${f(s.cagr)} düşüş ${f(s.mdd)}` + (s.trades != null ? ` işlem ${String(s.trades).padStart(4)} piyasada ${f(s.exposure)}` : "");
const key = c => `${c.tf}s EMA${c.fast}/${c.slow} ${c.mode} rejim:${c.regime || "yok"}`;
console.log(`${grid.length} ayar denendi. Seçim dönemi 2021-01 → 2024-06, gizli test 2024-07 → 2026-10\n`);
console.log(show("Al-tut 8 koin (seçim)  ", bh(24, START, SPLIT, COINS)));
console.log(show("Al-tut 8 koin (test)   ", bh(24, SPLIT, END, COINS)));
console.log(show("Al-tut BTC (test)      ", bh(24, SPLIT, END, ["BTCUSDT"])), "\n");
console.log("Seçim döneminde en iyi 8 ayar ve gizli test sonuçları:");
for (const r of results.slice(0, 8)) {
  const oos = run(r.cfg, SPLIT, END);
  console.log(key(r.cfg).padEnd(34), "|", show("seçim", r.is), "\n" + " ".repeat(34), "|", show("TEST ", oos));
}
const allOos = results.map(r => run(r.cfg, SPLIT, END).sharpe).sort((a, b) => a - b);
console.log(`\nTüm ${grid.length} ayarın test Sharpe medyanı: ${allOos[Math.floor(allOos.length / 2)].toFixed(2)}; pozitif olan: ${allOos.filter(x => x > 0).length}/${allOos.length}`);
