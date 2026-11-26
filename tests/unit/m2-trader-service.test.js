"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const storage = require("../../src/core/storage");
const { createTraderService, calcRsi, calcEma, buildSampleKlines } = require("../../src/services/trader-service");
const { createAgentOps, BLOCKED_RE } = require("../../src/services/agent-ops");
const { createApp } = require("../../server");

function httpReq(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload =
      body === null
        ? null
        : typeof body === "string"
        ? body
        : JSON.stringify(body);
    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders["Content-Type"]) {
      reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        agent: false,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe("M10: Trader service (paper/sample), /api/trader & agent-ops", () => {
  let tmpDir;
  let prevKey;
  let prevSecret;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m10-trader-"));
    prevKey = process.env.BINANCE_API_KEY;
    prevSecret = process.env.BINANCE_API_SECRET;
    delete process.env.BINANCE_API_KEY;
    delete process.env.BINANCE_API_SECRET;
  });

  after(() => {
    if (prevKey === undefined) delete process.env.BINANCE_API_KEY;
    else process.env.BINANCE_API_KEY = prevKey;
    if (prevSecret === undefined) delete process.env.BINANCE_API_SECRET;
    else process.env.BINANCE_API_SECRET = prevSecret;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("calcRsi/calcEma and sample klines are deterministic helpers", () => {
    const rows = buildSampleKlines("SOLUSDT", 40);
    assert.equal(rows.length, 40);
    const closes = rows.map((r) => Number(r[4]));
    const rsi = calcRsi(closes, 14);
    const ema = calcEma(closes, 9);
    assert.ok(rsi >= 0 && rsi <= 100);
    assert.ok(Number.isFinite(ema) && ema > 0);
  });

  it("starts in paper/sample mode without Binance keys and can buy/sell paper", async () => {
    const logs = [];
    const bus = { broadcast() {} };
    const trader = createTraderService({
      dataDir: tmpDir,
      storage,
      eventBus: bus,
      speechQueue: null,
      addAutopilotLog: (t, d) => logs.push(t + ": " + d),
    });

    assert.equal(trader.isPaperMode(), true);
    const status = trader.getStatus();
    assert.equal(status.paperMode, true);
    assert.equal(status.sampleData, true);
    assert.match(status.summary, /ÖRNEK|sample/i);

    const buy = await trader.manualBuy("DOGETRY", 50);
    assert.equal(buy.ok, true);
    assert.equal(buy.sampleData, true);
    assert.match(buy.message, /ÖRNEK VERİ/);

    const afterBuy = trader.getStatus();
    assert.ok(afterBuy.positions.length >= 1);

    const sell = await trader.manualSell("DOGETRY");
    assert.equal(sell.ok, true);
    assert.equal(sell.sampleData, true);

    const reset = trader.resetPaperAccount();
    assert.equal(reset.ok, true);
    assert.equal(trader.getStatus().positions.length, 0);
  });

  it("exposes /api/trader and /api/run trader_* actions over HTTP", async () => {
    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m10-http-"));
    const indexFile = path.join(appDir, "index.html");
    fs.writeFileSync(indexFile, "<html><body>ARGUS</body></html>", "utf8");
    const app = createApp({
      baseDir: appDir,
      dataDir: appDir,
      indexFile,
      port: 0,
      enableAutoStart: false,
      enableBackgroundTimers: false,
      enableDesktopShortcut: false,
      enableInstanceLock: true,
    });
    await app.start();
    try {
      const port = app.getPort();
      const getTrader = await httpReq(port, "GET", "/api/trader");
      assert.equal(getTrader.status, 200);
      assert.equal(getTrader.json.ok, true);
      assert.equal(getTrader.json.paperMode, true);

      const postBuy = await httpReq(port, "POST", "/api/trader", { action: "buy", symbol: "DOGETRY", amount: 50 });
      assert.equal(postBuy.status, 200);
      assert.equal(postBuy.json.ok, true);

      const runStatus = await httpReq(port, "POST", "/api/run", { action: "trader_status" });
      assert.equal(runStatus.status, 200);
      assert.equal(runStatus.json.ok, true);

      const postSell = await httpReq(port, "POST", "/api/trader", { action: "sell", symbol: "DOGETRY" });
      assert.equal(postSell.status, 200);
      assert.equal(postSell.json.ok, true);

      const postReset = await httpReq(port, "POST", "/api/trader", { action: "reset_paper" });
      assert.equal(postReset.status, 200);
      assert.equal(postReset.json.ok, true);
    } finally {
      await app.stop();
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it("agent-ops blocks destructive commands and gates shell behind ARGUS_AGENT_OPS", async () => {
    assert.ok(BLOCKED_RE.test("rm -rf /tmp/x"));
    const ops = createAgentOps({ addAutopilotLog() {}, eventBus: { broadcast() {} } });
    const blocked = await ops.runSafeCommand("rm -rf /something");
    assert.equal(blocked.ok, false);
    assert.match(blocked.message, /Guvenlik kilidi|yikici|engellendi/i);

    const prev = process.env.ARGUS_AGENT_OPS;
    delete process.env.ARGUS_AGENT_OPS;
    const gated = await ops.runSafeCommand("echo hello");
    assert.equal(gated.ok, false);
    assert.match(gated.message, /ARGUS_AGENT_OPS/);
    if (prev === undefined) delete process.env.ARGUS_AGENT_OPS;
    else process.env.ARGUS_AGENT_OPS = prev;
  });
});
