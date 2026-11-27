"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const dpapiVault = require("../../src/core/dpapi-vault");
const storage = require("../../src/core/storage");
const { createSecurityGuard } = require("../../src/api/security");
const { createRouter, buildHtmlCsp } = require("../../src/api/router");
const { WIDGET_HTML } = require("../../src/api/widget-view");
const { createTraderService } = require("../../src/services/trader-service");
const vaultCli = require("../../scripts/dpapi-vault-cli");

function makeFakeDpapiRunner() {
  return (action, b64) => {
    if (action === "protect") {
      return Buffer.from(`MOCKDPAPI:${b64}`, "utf8").toString("base64");
    }
    if (action === "unprotect") {
      const decoded = Buffer.from(b64, "base64").toString("utf8");
      if (!decoded.startsWith("MOCKDPAPI:")) {
        throw new Error("corrupt mock blob");
      }
      return decoded.slice("MOCKDPAPI:".length);
    }
    throw new Error(`unexpected action: ${action}`);
  };
}

function makeTestRouter({ traderService }) {
  return createRouter({
    staticCache: {
      getAsset: async () => Buffer.from("<html><script>console.log(1)</script></html>"),
    },
    eventBus: { addSseClient: () => {}, getClientCount: () => 0 },
    storage,
    systemMonitor: { getSystemTelemetry: () => ({}), getTopRamProcesses: async () => [] },
    automation: { scanDownloads: () => ({}), getAutoStartStatus: () => ({}) },
    speechQueue: { enqueueSpeech: () => {} },
    notesService: { listNotes: () => [], getNotes: () => [] },
    securityGuard: createSecurityGuard(),
    traderService,
    getBrain: () => null,
    getActivePort: () => 0,
    getAutopilotLog: () => [],
    addAutopilotLog: () => {},
    getProactiveAlerts: () => [],
    getPlugins: () => [],
    getAlarms: () => [],
  });
}

function makeTraderInDir(tmpDir, persistedState) {
  if (persistedState !== undefined) {
    fs.writeFileSync(
      path.join(tmpDir, "live-trader-state.json"),
      JSON.stringify(persistedState),
      "utf8"
    );
  }
  return createTraderService({
    dataDir: tmpDir,
    storage,
    eventBus: { broadcast: () => {} },
    speechQueue: { enqueueSpeech: () => {} },
    addAutopilotLog: () => {},
  });
}

describe("M7 — ARGUS Kar Widget v2 (profitVault + riskHaltActive) & DPAPI Vault CLI", () => {
  it("getWidgetSnapshot exposes profitVault telemetry (lockedProfitUsd/vaultBalance, sweepCount) with safe 0 defaults", () => {
    const dirEmpty = fs.mkdtempSync(path.join(os.tmpdir(), "argus-w2-empty-"));
    const dirTry = fs.mkdtempSync(path.join(os.tmpdir(), "argus-w2-try-"));
    const dirUsd = fs.mkdtempSync(path.join(os.tmpdir(), "argus-w2-usd-"));
    const dirBal = fs.mkdtempSync(path.join(os.tmpdir(), "argus-w2-bal-"));
    try {
      // 1. Default safe 0 when no state / empty profitVault
      const emptySnap = makeTraderInDir(dirEmpty).getWidgetSnapshot();
      assert.equal(emptySnap.ok, true);
      assert.deepEqual(
        {
          lockedProfitUsd: emptySnap.profitVault.lockedProfitUsd,
          vaultBalance: emptySnap.profitVault.vaultBalance,
          sweepCount: emptySnap.profitVault.sweepCount,
        },
        { lockedProfitUsd: 0, vaultBalance: 0, sweepCount: 0 }
      );
      assert.equal(emptySnap.riskHaltActive, false);
      assert.equal(emptySnap.riskHaltUntil, 0);

      // 2. Fallback from legacy lockedProfitTry + totalRealizedCount
      const trySnap = makeTraderInDir(dirTry, {
        quoteAsset: "USDT",
        paperCash: { TRY: 0, USDT: 100 },
        profitVault: {
          totalRealizedTry: 29.5,
          lockedProfitTry: 14.75,
          compoundedProfitTry: 14.75,
          totalRealizedCount: 4,
          vaultLockRatio: 0.5,
          lastRealizedAt: "2026-11-27T12:00:00.000Z",
        },
      }).getWidgetSnapshot();
      assert.equal(trySnap.profitVault.lockedProfitUsd, 14.75);
      assert.equal(trySnap.profitVault.vaultBalance, 14.75);
      assert.equal(trySnap.profitVault.sweepCount, 4);
      assert.equal(trySnap.profitVault.lastRealizedAt, "2026-11-27T12:00:00.000Z");

      // 3. Explicit lockedProfitUsd + sweepCount
      const usdSnap = makeTraderInDir(dirUsd, {
        quoteAsset: "USDT",
        paperCash: { TRY: 0, USDT: 100 },
        profitVault: {
          lockedProfitUsd: 28.4,
          sweepCount: 7,
        },
      }).getWidgetSnapshot();
      assert.equal(usdSnap.profitVault.lockedProfitUsd, 28.4);
      assert.equal(usdSnap.profitVault.vaultBalance, 28.4);
      assert.equal(usdSnap.profitVault.sweepCount, 7);

      // 4. Explicit vaultBalance alias
      const balSnap = makeTraderInDir(dirBal, {
        quoteAsset: "USDT",
        paperCash: { TRY: 0, USDT: 100 },
        profitVault: {
          vaultBalance: 19.25,
          sweepCount: 3,
        },
      }).getWidgetSnapshot();
      assert.equal(balSnap.profitVault.lockedProfitUsd, 19.25);
      assert.equal(balSnap.profitVault.vaultBalance, 19.25);
      assert.equal(balSnap.profitVault.sweepCount, 3);
    } finally {
      for (const d of [dirEmpty, dirTry, dirUsd, dirBal]) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it("getWidgetSnapshot exposes riskHaltActive and riskHaltUntil accurately and serves them over /api/trader/widget", async () => {
    const dirActive = fs.mkdtempSync(path.join(os.tmpdir(), "argus-w2-halt-on-"));
    const dirExpired = fs.mkdtempSync(path.join(os.tmpdir(), "argus-w2-halt-off-"));
    try {
      const futureTs = Date.now() + 60 * 60 * 1000;
      const pastTs = Date.now() - 10 * 60 * 1000;

      const activeTrader = makeTraderInDir(dirActive, {
        quoteAsset: "USDT",
        paperCash: { TRY: 0, USDT: 120 },
        riskHaltUntil: futureTs,
        profitVault: { lockedProfitUsd: 16.2, sweepCount: 2 },
      });
      const activeSnap = activeTrader.getWidgetSnapshot();
      assert.equal(activeSnap.riskHaltActive, true);
      assert.equal(activeSnap.riskHaltUntil, futureTs);
      assert.equal(activeSnap.profitVault.lockedProfitUsd, 16.2);
      assert.equal(activeSnap.profitVault.sweepCount, 2);

      const expiredTrader = makeTraderInDir(dirExpired, {
        quoteAsset: "USDT",
        paperCash: { TRY: 0, USDT: 120 },
        riskHaltUntil: pastTs,
      });
      const expiredSnap = expiredTrader.getWidgetSnapshot();
      assert.equal(expiredSnap.riskHaltActive, false);
      assert.equal(expiredSnap.riskHaltUntil, pastTs);

      // Verify over HTTP /api/trader/widget and /widget
      const server = http.createServer(makeTestRouter({ traderService: activeTrader }));
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/trader/widget`);
        assert.equal(res.status, 200);
        const json = await res.json();
        assert.equal(json.riskHaltActive, true);
        assert.equal(json.riskHaltUntil, futureTs);
        assert.equal(json.profitVault.lockedProfitUsd, 16.2);
        assert.equal(json.profitVault.vaultBalance, 16.2);
        assert.equal(json.profitVault.sweepCount, 2);

        const htmlRes = await fetch(`http://127.0.0.1:${port}/widget`);
        assert.equal(htmlRes.status, 200);
        assert.equal(htmlRes.headers.get("content-security-policy"), buildHtmlCsp(WIDGET_HTML));
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      fs.rmSync(dirActive, { recursive: true, force: true });
      fs.rmSync(dirExpired, { recursive: true, force: true });
    }
  });

  it("updated WIDGET_HTML preserves strict SHA-256 CSP (zero unsafe-inline / inline handlers / innerHTML) and renders vault & risk-halt states", async () => {
    const normalized = WIDGET_HTML.replace(/\r\n?/g, "\n");
    const scriptMatches = [...normalized.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
    assert.equal(scriptMatches.length, 1, "WIDGET_HTML must contain exactly one inline script");
    const scriptBody = scriptMatches[0][2];

    // Strict SHA-256 CSP verification
    const csp = buildHtmlCsp(WIDGET_HTML);
    const scriptDirective = csp
      .split(";")
      .map((s) => s.trim())
      .find((s) => s.startsWith("script-src "));
    assert.ok(scriptDirective, "script-src directive missing");
    assert.ok(!scriptDirective.includes("'unsafe-inline'"), "script-src must not allow unsafe-inline");
    assert.ok(!scriptDirective.includes("'unsafe-hashes'"), "widget must not require unsafe-hashes");
    const expectedHash = `'sha256-${crypto.createHash("sha256").update(scriptBody, "utf8").digest("base64")}'`;
    assert.equal(scriptDirective, `script-src 'self' ${expectedHash}`);
    assert.ok(csp.includes("object-src 'none'"));
    assert.ok(csp.includes("frame-ancestors 'none'"));

    // Zero inline on*= handlers anywhere in HTML or JS strings, zero innerHTML
    assert.deepEqual(normalized.match(/\bon[a-z]+\s*=\s*["']/gi) || [], []);
    assert.ok(!scriptBody.includes("innerHTML"), "widget script must use textContent/DOM nodes only");
    assert.doesNotThrow(() => new vm.Script(scriptBody, { filename: "widget-view-v2.js" }));

    // Execute inline script against a minimal DOM harness to verify live v2 rendering
    const makeEl = () => ({
      className: "",
      textContent: "",
      title: "",
      children: [],
      listeners: {},
      classList: {
        classes: new Set(),
        toggle(c) {
          if (this.classes.has(c)) this.classes.delete(c);
          else this.classes.add(c);
        },
      },
      replaceChildren() {
        this.children = [];
      },
      appendChild(node) {
        this.children.push(node);
      },
      append(...nodes) {
        this.children.push(...nodes);
      },
      addEventListener(evt, fn) {
        this.listeners[evt] = fn;
      },
    });

    const elements = new Map();
    for (const id of [
      "card",
      "dot",
      "equity",
      "peak",
      "riskBadge",
      "today",
      "breakdown",
      "counts",
      "vault",
      "positions",
      "foot",
      "btnRefresh",
      "btnCompact",
    ]) {
      elements.set(id, makeEl());
    }

    let payloadQueue = [
      {
        currencySymbol: "$",
        equity: 103.99,
        peakEquity: 105.55,
        drawdownPct: 1.48,
        todayPnl: 0.288,
        realizedPnl: -0.193,
        unrealizedPnl: 0.48,
        closedCount: 5,
        winningCount: 0,
        profitVault: { lockedProfitUsd: 0, vaultBalance: 0, sweepCount: 0 },
        riskHaltActive: false,
        riskHaltUntil: 0,
        positions: [],
        dataTime: "12:00:00",
        refreshedAt: "12:00:01",
        priceSource: "canlı fiyat",
      },
      {
        currencySymbol: "$",
        equity: 118.5,
        peakEquity: 118.5,
        drawdownPct: 0,
        todayPnl: 4.5,
        realizedPnl: 4.5,
        unrealizedPnl: 0,
        closedCount: 3,
        winningCount: 3,
        profitVault: { lockedProfitUsd: 18.5, vaultBalance: 18.5, sweepCount: 3 },
        riskHaltActive: true,
        riskHaltUntil: Date.now() + 3600000,
        positions: [],
        dataTime: "12:05:00",
        refreshedAt: "12:05:01",
        priceSource: "canlı fiyat",
      },
    ];

    const sandbox = {
      document: {
        getElementById: (id) => elements.get(id),
        createElement: () => makeEl(),
      },
      localStorage: { getItem: () => "" },
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => payloadQueue.shift(),
      }),
      setInterval: () => 0,
      Date,
      Number,
      Math,
      Array,
      String,
      Boolean,
      Error,
    };

    vm.runInNewContext(scriptBody, sandbox);
    await new Promise((r) => setImmediate(r));

    // Render #1: vault = 0, riskHaltActive = false (hidden cleanly)
    assert.equal(elements.get("dot").className, "dot");
    assert.equal(elements.get("riskBadge").className, "risk-badge");
    assert.equal(elements.get("riskBadge").textContent, "");
    assert.equal(elements.get("vault").className, "vault");
    assert.equal(elements.get("vault").textContent, "");

    // Trigger refresh -> Render #2: vault > 0, riskHaltActive = true
    await elements.get("btnRefresh").listeners.click();
    assert.equal(elements.get("dot").className, "dot halted");
    assert.equal(elements.get("riskBadge").className, "risk-badge active");
    assert.equal(elements.get("riskBadge").textContent, "RİSK KİLİDİ AKTİF");
    assert.equal(elements.get("vault").className, "vault visible");
    assert.equal(elements.get("vault").textContent, "Kilitli Kâr: +$18.50 • 3 kilit");
  });

  it("dpapi-vault-cli status and seal audit & seal ai-config.json and security.json atomically with zero secret leaks", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-vault-cli-"));
    const fakeRunner = makeFakeDpapiRunner();
    const secrets = {
      geminiApiKey: "AIzaSy-ALREADY-SEALED-SECRET-001",
      grokApiKey: "xai-PLAIN-GROK-SECRET-002",
      binanceApiKey: "BINANCE-PLAIN-KEY-003",
      binanceApiSecret: "BINANCE-PLAIN-SECRET-004",
      tokenSecret: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
    };

    try {
      const preSealedGemini = dpapiVault.sealSecret(secrets.geminiApiKey, fakeRunner);
      const aiConfigPath = path.join(tmpDir, "ai-config.json");
      const securityPath = path.join(tmpDir, "security.json");

      fs.writeFileSync(
        aiConfigPath,
        JSON.stringify(
          {
            provider: "grok",
            geminiModel: "gemini-2.5-flash",
            geminiApiKey: preSealedGemini,
            grokApiKey: secrets.grokApiKey,
            groqApiKey: "",
            binanceApiKey: secrets.binanceApiKey,
            binanceApiSecret: secrets.binanceApiSecret,
          },
          null,
          2
        ),
        "utf8"
      );
      fs.writeFileSync(
        securityPath,
        JSON.stringify(
          {
            lanLockEnabled: true,
            pinHash: "deadbeef",
            pinSalt: "cafebabe",
            requireLocalhostAuth: false,
            tokenSecret: secrets.tokenSecret,
          },
          null,
          2
        ),
        "utf8"
      );

      // 1. status (text + --json) reports sealed/plaintext/unset accurately and NEVER leaks any secret
      let statusTextOut = "";
      const statusText = vaultCli.runCli(["status", "--data-dir", tmpDir], {
        stdout: (s) => {
          statusTextOut += s;
        },
        stderr: () => {},
      });
      assert.equal(statusText.exitCode, 0);
      assert.equal(statusText.report.ok, true);
      assert.equal(statusText.report.summary.sealedCount, 1);
      assert.equal(statusText.report.summary.plaintextCount, 4);
      assert.equal(statusText.report.summary.unsetCount, 3);

      let statusJsonOut = "";
      const statusJson = vaultCli.runCli(["status", "--data-dir", tmpDir, "--json"], {
        stdout: (s) => {
          statusJsonOut += s;
        },
        stderr: () => {},
      });
      assert.equal(statusJson.exitCode, 0);
      const parsedStatus = JSON.parse(statusJsonOut);
      const aiStatus = parsedStatus.files.find((f) => f.file === "ai-config.json");
      const secStatus = parsedStatus.files.find((f) => f.file === "security.json");
      assert.equal(aiStatus.fields.geminiApiKey, "sealed");
      assert.equal(aiStatus.fields.grokApiKey, "plaintext");
      assert.equal(aiStatus.fields.groqApiKey, "unset");
      assert.equal(aiStatus.fields.binanceApiKey, "plaintext");
      assert.equal(aiStatus.fields.binanceApiSecret, "plaintext");
      assert.equal(secStatus.fields.tokenSecret, "plaintext");

      for (const secretVal of [...Object.values(secrets), preSealedGemini]) {
        assert.ok(!statusTextOut.includes(secretVal), "status text output leaked secret");
        assert.ok(!statusJsonOut.includes(secretVal), "status JSON output leaked secret");
      }

      // 2. seal with mocked DPAPI runner seals all 4 plaintext secrets atomically
      let sealOut = "";
      const sealRes = vaultCli.runCli(["seal", "--data-dir", tmpDir], {
        runner: fakeRunner,
        stdout: (s) => {
          sealOut += s;
        },
        stderr: () => {},
      });
      assert.equal(sealRes.exitCode, 0);
      assert.equal(sealRes.report.ok, true);
      assert.equal(sealRes.report.summary.newlySealedCount, 4);
      assert.equal(sealRes.report.summary.sealedCount, 5);
      assert.equal(sealRes.report.summary.plaintextCount, 0);
      assert.equal(sealRes.report.summary.failedCount, 0);

      for (const secretVal of [...Object.values(secrets), preSealedGemini]) {
        assert.ok(!sealOut.includes(secretVal), "seal CLI output leaked secret");
        assert.ok(!JSON.stringify(sealRes.report).includes(secretVal), "seal report leaked secret");
      }

      // 3. Verify ZERO plaintext secret leaks anywhere on disk (including no leftover plaintext .bak files!)
      const diskFiles = fs.readdirSync(tmpDir);
      assert.deepEqual(diskFiles.sort(), ["ai-config.json", "security.json"]);
      for (const filename of diskFiles) {
        const raw = fs.readFileSync(path.join(tmpDir, filename), "utf8");
        for (const secretVal of Object.values(secrets)) {
          assert.ok(!raw.includes(secretVal), `plaintext secret leaked on disk in ${filename}`);
        }
      }

      // 4. Verify disk JSON is sealed with dpapi:v1:..., preserves non-secrets, and round-trips via unseal
      const sealedAiDisk = JSON.parse(fs.readFileSync(aiConfigPath, "utf8"));
      const sealedSecDisk = JSON.parse(fs.readFileSync(securityPath, "utf8"));
      assert.equal(sealedAiDisk.provider, "grok");
      assert.equal(sealedAiDisk.geminiModel, "gemini-2.5-flash");
      assert.equal(sealedAiDisk.geminiApiKey, preSealedGemini, "already-sealed field must not be double-sealed");
      assert.ok(sealedAiDisk.grokApiKey.startsWith(dpapiVault.DPAPI_PREFIX));
      assert.ok(sealedAiDisk.binanceApiKey.startsWith(dpapiVault.DPAPI_PREFIX));
      assert.ok(sealedAiDisk.binanceApiSecret.startsWith(dpapiVault.DPAPI_PREFIX));
      assert.equal(sealedAiDisk.groqApiKey, "");

      assert.equal(sealedSecDisk.lanLockEnabled, true);
      assert.equal(sealedSecDisk.pinHash, "deadbeef");
      assert.equal(sealedSecDisk.pinSalt, "cafebabe");
      assert.ok(sealedSecDisk.tokenSecret.startsWith(dpapiVault.DPAPI_PREFIX));

      const unsealedAi = dpapiVault.unsealConfigSecrets(
        sealedAiDisk,
        dpapiVault.SECRET_CONFIG_FIELDS,
        fakeRunner
      );
      assert.equal(unsealedAi.geminiApiKey, secrets.geminiApiKey);
      assert.equal(unsealedAi.grokApiKey, secrets.grokApiKey);
      assert.equal(unsealedAi.binanceApiKey, secrets.binanceApiKey);
      assert.equal(unsealedAi.binanceApiSecret, secrets.binanceApiSecret);
      assert.equal(dpapiVault.unsealSecret(sealedSecDisk.tokenSecret, fakeRunner), secrets.tokenSecret);

      // 5. Idempotency: second seal run makes zero changes
      const secondSeal = vaultCli.sealVault({ dataDir: tmpDir, runner: fakeRunner });
      assert.equal(secondSeal.ok, true);
      assert.equal(secondSeal.summary.newlySealedCount, 0);
      assert.equal(secondSeal.summary.sealedCount, 5);
      assert.equal(secondSeal.summary.plaintextCount, 0);
      assert.equal(secondSeal.files.every((f) => f.changed === false), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("dpapi-vault-cli handles missing files, invalid JSON without leaking contents, and failing DPAPI runner", () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-vault-empty-"));
    const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-vault-corrupt-"));
    const failDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-vault-fail-"));
    try {
      // Missing files: succeeds cleanly without creating files
      const emptyStatus = vaultCli.getVaultStatus({ dataDir: emptyDir });
      assert.equal(emptyStatus.ok, true);
      assert.equal(emptyStatus.summary.sealedCount, 0);
      assert.equal(emptyStatus.summary.plaintextCount, 0);
      assert.equal(emptyStatus.files.every((f) => f.exists === false), true);

      const emptySeal = vaultCli.sealVault({ dataDir: emptyDir, runner: makeFakeDpapiRunner() });
      assert.equal(emptySeal.ok, true);
      assert.deepEqual(fs.readdirSync(emptyDir), []);

      // Corrupt JSON: returns error and NEVER echoes raw secret bytes from invalid file
      const leakGuard = "CORRUPT_SECRET_SHOULD_NEVER_PRINT_999";
      fs.writeFileSync(
        path.join(corruptDir, "ai-config.json"),
        `{"grokApiKey": "${leakGuard}`,
        "utf8"
      );
      let corruptOut = "";
      const corruptRes = vaultCli.runCli(["status", "--data-dir", corruptDir], {
        stdout: (s) => {
          corruptOut += s;
        },
        stderr: (s) => {
          corruptOut += s;
        },
      });
      assert.equal(corruptRes.exitCode, 1);
      assert.equal(corruptRes.report.ok, false);
      assert.equal(
        corruptRes.report.files.find((f) => f.file === "ai-config.json").error,
        "invalid_json"
      );
      assert.ok(!corruptOut.includes(leakGuard), "invalid JSON error must not echo file contents");

      // Failing DPAPI runner: reports failure, leaves file unchanged, zero secret leak
      const failSecret = "FAIL_RUNNER_SECRET_888";
      const failSecPath = path.join(failDir, "security.json");
      const originalRaw = JSON.stringify({ lanLockEnabled: true, tokenSecret: failSecret });
      fs.writeFileSync(failSecPath, originalRaw, "utf8");
      let failOut = "";
      const failRes = vaultCli.runCli(["seal", "--data-dir", failDir], {
        runner: () => {
          throw new Error("dpapi failure");
        },
        stdout: (s) => {
          failOut += s;
        },
        stderr: (s) => {
          failOut += s;
        },
      });
      assert.equal(failRes.exitCode, 1);
      assert.equal(failRes.report.ok, false);
      assert.equal(failRes.report.summary.failedCount, 1);
      assert.equal(fs.readFileSync(failSecPath, "utf8"), originalRaw);
      assert.ok(!failOut.includes(failSecret), "failed seal output must not leak secret");
    } finally {
      for (const d of [emptyDir, corruptDir, failDir]) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });
});
