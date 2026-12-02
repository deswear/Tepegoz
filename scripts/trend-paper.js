"use strict";

// Paper trading only: public klines, no API keys, no orders. Run it every 4 hours.
const fs = require("fs");
const path = require("path");

const { TREND_CONFIG, trendSignals, paperStep, newPaperState } = require("../src/services/trend-strategy");

function arg(name, fallback) {
  const idx = process.argv.indexOf(name);
  return idx === -1 ? fallback : process.argv[idx + 1];
}

async function fetchClosedBars(symbol, nowMs, fetchFn = globalThis.fetch) {
  const url = `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=4h&limit=1000`;
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`${symbol} HTTP ${res.status}`);
  const rows = await res.json();
  return rows.filter((k) => Number(k[6]) < nowMs).map((k) => [k[0], +k[1], +k[2], +k[3], +k[4]]);
}

function alignBars(raw, coins) {
  const common = raw[coins[0]].map((b) => b[0]).filter((t) => coins.every((c) => raw[c].some((b) => b[0] === t)));
  const keep = new Set(common);
  const out = {};
  for (const c of coins) out[c] = raw[c].filter((b) => keep.has(b[0]));
  return out;
}

async function main() {
  const cfg = TREND_CONFIG;
  const stateFile = path.resolve(arg("--state", path.join(process.cwd(), ".cache", "trend-paper.json")));
  const nowMs = Date.now();
  const raw = {};
  for (const coin of cfg.coins) raw[coin] = await fetchClosedBars(coin, nowMs);
  const bars = alignBars(raw, cfg.coins);
  const signals = trendSignals(bars, cfg);
  const last = bars[cfg.coins[0]].length - 1;
  const targets = {};
  const latest = {};
  for (const coin of cfg.coins) {
    targets[coin] = signals[coin][last];
    latest[coin] = bars[coin][last][4];
  }
  const prev = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : newPaperState(cfg);
  const { state, log } = paperStep(prev, latest, targets, cfg);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

  const barTime = new Date(bars[cfg.coins[0]][last][0] + cfg.intervalHours * 3600e3).toISOString().slice(0, 16);
  const lines = [`Trend paper • son kapanan 4s mum: ${barTime} UTC • sanal bakiye ${state.equity} (başlangıç ${state.startCapital})`];
  for (const coin of cfg.coins) lines.push(`  ${coin.padEnd(9)} ${targets[coin] ? "TUT" : "NAKİT"}  ${latest[coin]}`);
  for (const t of log) lines.push(`  ${t.side} ${t.coin} @ ${t.price}`);
  process.stdout.write(lines.join("\n") + "\n");
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`[trend-paper] ${err && err.message ? err.message : err}\n`);
    process.exitCode = 1;
  });
}

module.exports = { fetchClosedBars, alignBars };
