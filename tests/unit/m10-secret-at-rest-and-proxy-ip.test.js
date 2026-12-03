"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const storage = require("../../src/core/storage");
const { createSecurityGuard } = require("../../src/api/security");
const { createTraderService } = require("../../src/services/trader-service");

function fakeReq(xff, socketAddr = "10.0.0.1") {
  return {
    method: "GET",
    headers: { host: "argus.example", ...(xff ? { "x-forwarded-for": xff } : {}) },
    socket: { remoteAddress: socketAddr },
  };
}

function failTimes(guard, req, n) {
  for (let i = 0; i < n; i += 1) {
    const res = guard.authorizeRequest(req, "/api/notes");
    assert.equal(res.ok, false);
  }
}

describe("M10 per-client rate limit behind a proxy", () => {
  const base = { lanLockEnabled: true, pin: "1234", rateLimitMaxFailures: 3 };

  it("keys failures on the proxy-appended X-Forwarded-For entry when trustProxyHops=1", () => {
    const guard = createSecurityGuard({ initialConfig: { ...base, trustProxyHops: 1 } });
    failTimes(guard, fakeReq("1.1.1.1"), 3);
    assert.equal(guard.isRateLimited(fakeReq("1.1.1.1")), true);
    assert.equal(guard.isRateLimited(fakeReq("2.2.2.2")), false, "other clients must not be locked out");
    assert.equal(
      guard.isRateLimited(fakeReq("9.9.9.9, 1.1.1.1")),
      true,
      "a forged left-hand entry must not escape the limit"
    );
  });

  it("ignores X-Forwarded-For by default (direct exposure cannot spoof it)", () => {
    const guard = createSecurityGuard({ initialConfig: base });
    failTimes(guard, fakeReq("1.1.1.1"), 3);
    assert.equal(guard.isRateLimited(fakeReq("2.2.2.2")), true);
  });
});

describe("M10 secrets are never written in plaintext without DPAPI", () => {
  it("security.json omits tokenSecret when it cannot be sealed", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m10-sec-"));
    const secFile = path.join(tmpDir, "security.json");
    try {
      const guard = createSecurityGuard({
        securityFile: secFile,
        storage,
        initialConfig: { lanLockEnabled: false },
      });
      const res = await guard.handleSecurityAction(fakeReq("", "127.0.0.1"), { action: "enable", pin: "4321" });
      assert.ok(res);
      const raw = fs.readFileSync(secFile, "utf8");
      assert.equal(JSON.parse(raw).lanLockEnabled, true);
      assert.ok(!raw.includes("tokenSecret"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enableLiveMode keeps Binance keys in memory instead of writing them to ai-config.json", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m10-trader-"));
    const cfgFile = path.join(tmpDir, "ai-config.json");
    const saved = {
      live: process.env.ARGUS_LIVE_TRADING,
      key: process.env.BINANCE_API_KEY,
      secret: process.env.BINANCE_API_SECRET,
    };
    process.env.ARGUS_LIVE_TRADING = "0";
    delete process.env.BINANCE_API_KEY;
    delete process.env.BINANCE_API_SECRET;
    try {
      const trader = createTraderService({
        dataDir: tmpDir,
        baseDir: tmpDir,
        aiConfigFile: cfgFile,
        storage,
        eventBus: { broadcast() {} },
        speechQueue: null,
        addAutopilotLog() {},
      });
      await trader.enableLiveMode({ binanceApiKey: "M10-PLAIN-KEY", binanceApiSecret: "M10-PLAIN-SECRET" });
      if (fs.existsSync(cfgFile)) {
        const raw = fs.readFileSync(cfgFile, "utf8");
        assert.ok(!raw.includes("M10-PLAIN-KEY") && !raw.includes("M10-PLAIN-SECRET"));
      }
      const status = trader.getStatus();
      assert.equal(status.credSource, "memory");
      assert.equal(status.hasApiKeys, true);
      assert.ok(!JSON.stringify(status).includes("M10-PLAIN-SECRET"));
    } finally {
      for (const [k, v] of [["ARGUS_LIVE_TRADING", saved.live], ["BINANCE_API_KEY", saved.key], ["BINANCE_API_SECRET", saved.secret]]) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
