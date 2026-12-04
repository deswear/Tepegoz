"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { createApp } = require("../../server");
const storage = require("../../src/core/storage");
const dpapiVault = require("../../src/core/dpapi-vault");
const { createTraderService } = require("../../src/services/trader-service");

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

function makeBinanceFetchMock({ expectedKey = null, delayMs = 0, calls = [] } = {}) {
  return async (url, opts = {}) => {
    const u = String(url);
    const hdrKey = opts && opts.headers ? opts.headers["X-MBX-APIKEY"] : undefined;
    calls.push({ url: u, method: opts.method || "GET", apiKey: hdrKey });
    if (hdrKey && String(hdrKey).startsWith(dpapiVault.DPAPI_PREFIX)) {
      throw new Error("DPAPI ciphertext must never be sent to Binance");
    }
    if (expectedKey && u.includes("signature=")) {
      assert.equal(hdrKey, expectedKey);
    }
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    const body = (obj) => ({
      ok: true,
      status: 200,
      json: async () => obj,
      text: async () => JSON.stringify(obj),
    });
    if (u.includes("/api/v3/time")) return body({ serverTime: Date.now() });
    if (u.includes("/fapi/v2/account")) return body({ assets: [], positions: [] });
    if (u.includes("/api/v3/account")) {
      return body({
        balances: [
          { asset: "TRY", free: "1500", locked: "0" },
          { asset: "USDT", free: "0", locked: "0" },
        ],
      });
    }
    if (u.includes("/api/v3/exchangeInfo")) {
      return body({
        symbols: [
          {
            baseAsset: "DOGE",
            quoteAsset: "TRY",
            filters: [
              { filterType: "LOT_SIZE", stepSize: "1", minQty: "1" },
              { filterType: "MIN_NOTIONAL", minNotional: "10" },
            ],
          },
        ],
      });
    }
    if (u.includes("/api/v3/klines")) {
      const rows = [];
      for (let i = 0; i < 60; i++) {
        rows.push([Date.now() - (60 - i) * 180000, "5.00", "5.05", "4.95", "5.00", "2000"]);
      }
      return body(rows);
    }
    if (u.includes("/api/v3/order") && u.includes("side=BUY")) {
      return body({ executedQty: "10", cummulativeQuoteQty: "50", orderId: 101 });
    }
    return body({});
  };
}

describe("M7: Trader API Credential Resolution, DPAPI Guard, AsyncLocalStorage Paper-Race Fix & Kill Switch", () => {
  let tmpRoot;
  let baseDir;
  let dataDir;
  let savedEnv;
  let prevFetch;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m7-creds-"));
    baseDir = path.join(tmpRoot, "app-base");
    dataDir = path.join(tmpRoot, "custom-data");
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    savedEnv = {
      BINANCE_API_KEY: process.env.BINANCE_API_KEY,
      BINANCE_API_SECRET: process.env.BINANCE_API_SECRET,
      ARGUS_BINANCE_API_KEY: process.env.ARGUS_BINANCE_API_KEY,
      ARGUS_BINANCE_API_SECRET: process.env.ARGUS_BINANCE_API_SECRET,
      ARGUS_LIVE_TRADING: process.env.ARGUS_LIVE_TRADING,
    };
    delete process.env.BINANCE_API_KEY;
    delete process.env.BINANCE_API_SECRET;
    delete process.env.ARGUS_BINANCE_API_KEY;
    delete process.env.ARGUS_BINANCE_API_SECRET;
    delete process.env.ARGUS_LIVE_TRADING;
    prevFetch = global.fetch;
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    global.fetch = prevFetch;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("resolves Binance credentials from baseDir/ai-config.json when dataDir !== baseDir, enforces env > data-dir > base-dir precedence, and never leaks keys", async () => {
    const baseKey = "LIVE_BASE_KEY_SECRET_9911";
    const baseSecret = "LIVE_BASE_SECRET_TOKEN_8822";
    const dataKey = "LIVE_DATA_KEY_SECRET_7733";
    const dataSecret = "LIVE_DATA_SECRET_TOKEN_6644";
    const envKey = "LIVE_ENV_KEY_SECRET_5555";
    const envSecret = "LIVE_ENV_SECRET_TOKEN_4466";

    // dataDir has ai-config.json with only AI settings (no Binance keys); baseDir has Binance keys with whitespace
    fs.writeFileSync(
      path.join(dataDir, "ai-config.json"),
      JSON.stringify({ provider: "grok", grokModel: "grok-3-mini" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(baseDir, "ai-config.json"),
      JSON.stringify({
        binanceApiKey: `  ${baseKey}  `,
        binanceApiSecret: `  ${baseSecret}\n`,
      }),
      "utf8"
    );

    const calls = [];
    global.fetch = makeBinanceFetchMock({ expectedKey: baseKey, calls });

    const trader = createTraderService({
      dataDir,
      baseDir,
      storage,
      eventBus: { broadcast() {} },
      speechQueue: null,
      addAutopilotLog() {},
    });

    assert.equal(trader.isPaperMode(), false);
    const stBase = trader.getStatus();
    assert.equal(stBase.paperMode, false);
    assert.equal(stBase.credSource, "base-dir");
    assert.equal(stBase.hasApiKeys, true);
    assert.equal(stBase.credWarning, null);

    const stBaseJson = JSON.stringify(stBase);
    assert.equal(stBaseJson.includes(baseKey), false);
    assert.equal(stBaseJson.includes(baseSecret), false);

    // Live manualBuy must sign using the trimmed baseDir key
    const buy = await trader.manualBuy("DOGETRY", 50);
    assert.equal(buy.ok, true, buy.message);
    assert.ok(calls.some((c) => c.url.includes("/api/v3/account") && c.apiKey === baseKey));

    // dataDir/ai-config.json takes precedence over baseDir/ai-config.json once populated
    fs.writeFileSync(
      path.join(dataDir, "ai-config.json"),
      JSON.stringify({ binanceApiKey: dataKey, binanceApiSecret: dataSecret }),
      "utf8"
    );
    const stData = trader.getStatus();
    assert.equal(stData.credSource, "data-dir");
    assert.equal(stData.hasApiKeys, true);
    assert.equal(stData.credWarning, null);
    assert.equal(JSON.stringify(stData).includes(dataKey), false);
    assert.equal(JSON.stringify(stData).includes(dataSecret), false);

    // Environment variables take highest precedence over both files
    process.env.BINANCE_API_KEY = ` ${envKey} `;
    process.env.BINANCE_API_SECRET = ` ${envSecret} `;
    const stEnv = trader.getStatus();
    assert.equal(stEnv.credSource, "env");
    assert.equal(stEnv.hasApiKeys, true);
    assert.equal(stEnv.credWarning, null);
    assert.equal(JSON.stringify(stEnv).includes(envKey), false);
    assert.equal(JSON.stringify(stEnv).includes(envSecret), false);
  });

  it("wires baseDir into createTraderService inside server.js createApp and preserves Binance keys across /api/ai-config updates without leaking secrets", async () => {
    const indexFile = path.join(baseDir, "index.html");
    fs.writeFileSync(indexFile, "<html><body>ARGUS M7</body></html>", "utf8");

    const baseKey = "APP_BASE_BINANCE_KEY_1234";
    const baseSecret = "APP_BASE_BINANCE_SECRET_5678";
    fs.writeFileSync(
      path.join(baseDir, "ai-config.json"),
      JSON.stringify({ binanceApiKey: baseKey, binanceApiSecret: baseSecret }),
      "utf8"
    );

    const app = createApp({
      baseDir,
      dataDir,
      indexFile,
      port: 0,
      enableAutoStart: false,
      enableBackgroundTimers: false,
      enableDesktopShortcut: false,
      enableInstanceLock: false,
    });
    await app.start();

    try {
      const port = app.getPort();
      const trRes = await httpReq(port, "GET", "/api/trader");
      assert.equal(trRes.status, 200);
      assert.equal(trRes.json.paperMode, false);
      assert.equal(trRes.json.credSource, "base-dir");
      assert.equal(trRes.json.hasApiKeys, true);
      assert.equal(trRes.json.credWarning, null);
      assert.equal(trRes.text.includes(baseKey), false);
      assert.equal(trRes.text.includes(baseSecret), false);

      const stRes = await httpReq(port, "GET", "/api/status");
      assert.equal(stRes.status, 200);
      assert.equal(stRes.json.trader.paperMode, false);
      assert.equal(stRes.json.trader.credSource, "base-dir");
      assert.equal(stRes.json.trader.hasApiKeys, true);
      assert.equal(stRes.text.includes(baseKey), false);
      assert.equal(stRes.text.includes(baseSecret), false);

      // Saving Binance keys via POST /api/ai-config persists to dataDir without leaking secrets
      const uiKey = "UI_SAVED_BINANCE_KEY_9090";
      const uiSecret = "UI_SAVED_BINANCE_SECRET_8080";
      const postCfg = await httpReq(port, "POST", "/api/ai-config", {
        provider: "grok",
        binanceApiKey: uiKey,
        binanceApiSecret: uiSecret,
      });
      assert.equal(postCfg.status, 200);
      assert.equal(postCfg.json.hasBinanceKeys, true);
      assert.equal(postCfg.text.includes(uiKey), false);
      assert.equal(postCfg.text.includes(uiSecret), false);

      const trAfterUi = await httpReq(port, "GET", "/api/trader");
      assert.equal(trAfterUi.status, 200);
      assert.equal(trAfterUi.json.paperMode, false);
      assert.equal(trAfterUi.json.credSource, "data-dir");
      assert.equal(trAfterUi.json.hasApiKeys, true);
      assert.equal(trAfterUi.text.includes(uiKey), false);
      assert.equal(trAfterUi.text.includes(uiSecret), false);

      // Unrelated /api/ai-config update must preserve Binance keys without leaking them
      const patchProvider = await httpReq(port, "POST", "/api/ai-config", { provider: "local" });
      assert.equal(patchProvider.status, 200);
      assert.equal(patchProvider.json.hasBinanceKeys, true);
      assert.equal(patchProvider.text.includes(uiKey), false);
      assert.equal(patchProvider.text.includes(uiSecret), false);

      const getCfg = await httpReq(port, "GET", "/api/ai-config");
      assert.equal(getCfg.status, 200);
      assert.equal(getCfg.json.hasBinanceKeys, true);
      assert.equal(getCfg.text.includes(uiKey), false);
      assert.equal(getCfg.text.includes(uiSecret), false);
    } finally {
      await app.stop();
    }
  });

  it("unseals valid dpapi:v1:... credentials via dpapi-vault and safely rejects undecryptable dpapi:v1:... values with credWarning", async () => {
    const plainKey = "DPAPI_PLAINTEXT_BINANCE_KEY_42";
    const plainSecret = "DPAPI_PLAINTEXT_BINANCE_SECRET_99";

    // Mock symmetric DPAPI runner (mirrors m5-widget-and-security.test.js)
    const mockRunner = (action, b64Input) => {
      if (action === "protect") {
        return Buffer.from("SEALED:" + b64Input, "utf8").toString("base64");
      }
      const decoded = Buffer.from(b64Input, "base64").toString("utf8");
      if (!decoded.startsWith("SEALED:")) throw new Error("invalid dpapi blob");
      return decoded.slice("SEALED:".length);
    };

    const sealedKey = dpapiVault.sealSecret(plainKey, mockRunner);
    const sealedSecret = dpapiVault.sealSecret(plainSecret, mockRunner);
    assert.ok(sealedKey.startsWith(dpapiVault.DPAPI_PREFIX));
    assert.ok(sealedSecret.startsWith(dpapiVault.DPAPI_PREFIX));

    // Include surrounding whitespace around dpapi:v1:... to verify trim-before-unseal
    fs.writeFileSync(
      path.join(baseDir, "ai-config.json"),
      JSON.stringify({
        binanceApiKey: `  ${sealedKey}  `,
        binanceApiSecret: ` ${sealedSecret} `,
      }),
      "utf8"
    );

    const calls = [];
    global.fetch = makeBinanceFetchMock({ expectedKey: plainKey, calls });

    // 1. Working DPAPI unseal -> live mode active, decrypted plaintext sent to Binance
    const unsealedTrader = createTraderService({
      dataDir,
      baseDir,
      storage,
      eventBus: { broadcast() {} },
      speechQueue: null,
      addAutopilotLog() {},
      unsealSecret: (v) => dpapiVault.unsealSecret(v, mockRunner),
    });

    assert.equal(unsealedTrader.isPaperMode(), false);
    const okStatus = unsealedTrader.getStatus();
    assert.equal(okStatus.credSource, "base-dir");
    assert.equal(okStatus.hasApiKeys, true);
    assert.equal(okStatus.credWarning, null);
    assert.equal(JSON.stringify(okStatus).includes(plainKey), false);
    assert.equal(JSON.stringify(okStatus).includes(sealedKey), false);

    const liveBuy = await unsealedTrader.manualBuy("DOGETRY", 50);
    assert.equal(liveBuy.ok, true, liveBuy.message);
    assert.ok(calls.some((c) => c.apiKey === plainKey));

    // 2. Real non-Windows / broken DPAPI unseal returning "" -> rejected with dpapi_unseal_failed
    const badCalls = [];
    global.fetch = makeBinanceFetchMock({ calls: badCalls });
    const failedTrader = createTraderService({
      dataDir,
      baseDir,
      storage,
      eventBus: { broadcast() {} },
      speechQueue: null,
      addAutopilotLog() {},
      unsealSecret: () => "",
    });

    assert.equal(failedTrader.isPaperMode(), true);
    const badStatus = failedTrader.getStatus();
    assert.equal(badStatus.paperMode, true);
    assert.equal(badStatus.credSource, "none");
    assert.equal(badStatus.hasApiKeys, false);
    assert.equal(badStatus.credWarning, "dpapi_unseal_failed");
    assert.equal(JSON.stringify(badStatus).includes(sealedKey), false);

    const enableRejected = await failedTrader.enableLiveMode();
    assert.equal(enableRejected.ok, false);
    assert.equal(enableRejected.paperMode, true);
    assert.equal(enableRejected.credWarning, "dpapi_unseal_failed");
    assert.equal(badCalls.length, 0);

    // 3. Broken unseal returning raw dpapi:v1:... ciphertext unchanged -> still rejected, NEVER sent to Binance
    const passthroughTrader = createTraderService({
      dataDir,
      baseDir,
      storage,
      eventBus: { broadcast() {} },
      speechQueue: null,
      addAutopilotLog() {},
      unsealSecret: (v) => v,
    });

    assert.equal(passthroughTrader.isPaperMode(), true);
    const ptStatus = passthroughTrader.getStatus();
    assert.equal(ptStatus.credSource, "none");
    assert.equal(ptStatus.hasApiKeys, false);
    assert.equal(ptStatus.credWarning, "dpapi_unseal_failed");
    assert.equal(badCalls.length, 0);
  });

  it("isolates paper simulation with AsyncLocalStorage so concurrent isPaperMode(), getStatus(), and manualBuy() stay live during runFastForward and realizeProfit", async () => {
    const liveKey = "CONCURRENCY_LIVE_KEY_7777";
    const liveSecret = "CONCURRENCY_LIVE_SECRET_8888";
    process.env.BINANCE_API_KEY = liveKey;
    process.env.BINANCE_API_SECRET = liveSecret;

    // Part A: runFastForward alone must make ZERO live Binance HTTP calls while concurrent outside probes stay live (false)
    const ffOnlyCalls = [];
    global.fetch = makeBinanceFetchMock({ expectedKey: liveKey, delayMs: 2, calls: ffOnlyCalls });

    const observedDuringFf = [];
    const observedStatusDuringFf = [];
    const traderA = createTraderService({
      dataDir,
      baseDir,
      storage,
      eventBus: { broadcast() {} },
      speechQueue: null,
      addAutopilotLog() {},
    });
    assert.equal(traderA.isPaperMode(), false);

    let ffDone = false;
    const ffPromise = traderA.runFastForward({ steps: 10, silent: true }).finally(() => {
      ffDone = true;
    });
    const probePromise = (async () => {
      let count = 0;
      while (!ffDone || count < 5) {
        observedDuringFf.push(traderA.isPaperMode());
        observedStatusDuringFf.push(traderA.getStatus().paperMode);
        count += 1;
        await new Promise((r) => setImmediate(r));
        if (count > 200) break;
      }
    })();

    const [ffRes] = await Promise.all([ffPromise, probePromise]);
    // Live mode refuses the simulation: it shares state with real positions and would forget them.
    assert.equal(ffRes.ok, false);
    assert.equal(ffRes.code, "live_mode");
    assert.equal(ffOnlyCalls.length, 0, "runFastForward must never hit live Binance API");
    assert.ok(observedDuringFf.length >= 5);
    assert.ok(
      observedDuringFf.every((v) => v === false),
      `Expected every concurrent isPaperMode() to stay false, saw: ${JSON.stringify(observedDuringFf)}`
    );
    assert.ok(
      observedStatusDuringFf.every((v) => v === false),
      `Expected every concurrent getStatus().paperMode to stay false, saw: ${JSON.stringify(observedStatusDuringFf)}`
    );

    // Part B: Concurrent manualBuy() outside paperSimContext while realizeProfit() awaits inside paperSimContext must hit live Binance API
    const calls = [];
    global.fetch = makeBinanceFetchMock({ expectedKey: liveKey, delayMs: 3, calls });
    const dirB = fs.mkdtempSync(path.join(tmpRoot, "conc-b-"));
    const traderB = createTraderService({
      dataDir: dirB,
      baseDir,
      storage,
      eventBus: { broadcast() {} },
      speechQueue: null,
      addAutopilotLog() {},
    });

    const observedDuringRealize = [];
    let realizeDone = false;
    const realizePromise = traderB.realizeProfit({ steps: 6, silent: true }).finally(() => {
      realizeDone = true;
    });
    const realizeProbePromise = (async () => {
      let count = 0;
      while (!realizeDone || count < 5) {
        observedDuringRealize.push(traderB.isPaperMode());
        count += 1;
        await new Promise((r) => setImmediate(r));
        if (count > 200) break;
      }
    })();
    const liveBuyPromise = (async () => {
      await new Promise((r) => setImmediate(r));
      return traderB.manualBuy("DOGETRY", 50);
    })();

    const [realizeRes, , buyRes] = await Promise.all([realizePromise, realizeProbePromise, liveBuyPromise]);
    assert.equal(realizeRes.ok, true);
    assert.ok(observedDuringRealize.length >= 5);
    assert.ok(
      observedDuringRealize.every((v) => v === false),
      `Expected every concurrent isPaperMode() during realizeProfit to stay false`
    );
    assert.notEqual(buyRes.sampleData, true, "Concurrent manualBuy outside paperSimContext must not execute as paper");
    assert.ok(
      calls.some((c) => c.url.includes("/api/v3/account") && c.apiKey === liveKey),
      "Expected concurrent manualBuy to authenticate against live Binance /api/v3/account"
    );
  });

  it("does not run startup paper warmup fast_forward over live wallet state when real Binance credentials are active", async () => {
    const liveKey = "STARTUP_LIVE_KEY_3141";
    const liveSecret = "STARTUP_LIVE_SECRET_5926";
    process.env.BINANCE_API_KEY = liveKey;
    process.env.BINANCE_API_SECRET = liveSecret;

    const calls = [];
    global.fetch = makeBinanceFetchMock({ expectedKey: liveKey, calls });

    const trader = createTraderService({
      dataDir,
      baseDir,
      storage,
      eventBus: { broadcast() {} },
      speechQueue: null,
      addAutopilotLog() {},
    });

    assert.equal(trader.getStatus().stats.wins, 0);
    trader.start();
    try {
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(trader.isPaperMode(), false);
      const st = trader.getStatus();
      assert.equal(st.paperMode, false);
      assert.equal(st.stats.wins, 0, "Startup in live mode must not inject paper warmup wins");
      assert.ok(
        calls.some((c) => c.url.includes("/api/v3/account") && c.apiKey === liveKey),
        "Startup in live mode must sync live Binance wallet"
      );
    } finally {
      trader.stop();
    }
  });

  it("forces paper mode cleanly when ARGUS_LIVE_TRADING=0 even with valid API keys present", async () => {
    process.env.BINANCE_API_KEY = "KILLSWITCH_KEY_1111";
    process.env.BINANCE_API_SECRET = "KILLSWITCH_SECRET_2222";
    process.env.ARGUS_LIVE_TRADING = "0";

    const calls = [];
    global.fetch = makeBinanceFetchMock({ calls });

    const trader = createTraderService({
      dataDir,
      baseDir,
      storage,
      eventBus: { broadcast() {} },
      speechQueue: null,
      addAutopilotLog() {},
    });

    assert.equal(trader.isPaperMode(), true);
    const st = trader.getStatus();
    assert.equal(st.paperMode, true);
    assert.equal(st.hasApiKeys, true);
    assert.equal(st.credSource, "env");
    assert.equal(st.liveTradingDisabled, true);
    assert.equal(st.credWarning, "live_trading_disabled");
    assert.equal(JSON.stringify(st).includes("KILLSWITCH_KEY_1111"), false);
    assert.equal(JSON.stringify(st).includes("KILLSWITCH_SECRET_2222"), false);

    const paperBuy = await trader.manualBuy("DOGETRY", 50);
    assert.equal(paperBuy.ok, true);
    assert.equal(paperBuy.sampleData, true);
    assert.equal(calls.length, 0, "ARGUS_LIVE_TRADING=0 must never send live Binance HTTP calls");

    const liveAttempt = await trader.enableLiveMode();
    assert.equal(liveAttempt.ok, false);
    assert.equal(liveAttempt.paperMode, true);
    assert.equal(liveAttempt.liveMode, false);

    // Clearing ARGUS_LIVE_TRADING restores live mode immediately
    delete process.env.ARGUS_LIVE_TRADING;
    assert.equal(trader.isPaperMode(), false);
    const stLive = trader.getStatus();
    assert.equal(stLive.paperMode, false);
    assert.equal(stLive.liveTradingDisabled, false);
    assert.equal(stLive.credWarning, null);
  });
});
