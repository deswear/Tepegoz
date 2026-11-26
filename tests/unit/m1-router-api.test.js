const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { createApp } = require("../../server");
const { ArgusEventBus } = require("../../src/core/event-bus");
const { createSecurityGuard } = require("../../src/api/security");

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

function createMockServices() {
  let autoStart = false;
  return {
    systemMonitor: {
      getLanIp: () => "192.168.1.99",
      getTopRamProcesses: async () => [{ name: "node", count: 1, memMb: 55.2 }],
      runRamBoost: async (logFn) => {
        if (logFn) logFn("RAM Boost", "mock");
        return { ok: true, beforeFreeMb: 1000, afterFreeMb: 1200, freedMb: 200, message: "mock boost" };
      },
      runThermalCoolDown: async (logFn) => {
        if (logFn) logFn("Cool Down", "mock");
        return { ok: true, beforeFreeMb: 1000, afterFreeMb: 1300, freedMb: 300, message: "mock cool" };
      },
      getSystemTelemetry: (activePort) => ({
        hostname: "TEST-HOST",
        platform: "win32",
        cpuModel: "Test CPU",
        cpuCores: 8,
        totalMemGb: 8,
        freeMemGb: 4,
        ramUsedPct: 50,
        uptimeHrs: 2,
        lanIp: "192.168.1.99",
        lanUrl: `http://192.168.1.99:${activePort}`,
      }),
    },
    automation: {
      STARTUP_CMD_PATH: "C:\\mock\\Startup\\Jarvis-AutoStart.cmd",
      openUrlInBrowser: () => true,
      runWindowsApp: () => true,
      lockWorkstation: () => {},
      cleanTempFiles: () => ({ ok: true, deleted: 3, freedMb: 1.5, message: "cleaned" }),
      scanDownloads: () => ({ totalFiles: 2, totalMb: 1.2, categories: {} }),
      organizeDownloads: () => ({ ok: true, movedCount: 2, message: "organized" }),
      readClipboardText: async () => "Pano test metni",
      isAutoStartEnabled: () => autoStart,
      setAutoStart: (enabled) => {
        autoStart = enabled;
        return { ok: true, enabled };
      },
      ensureDesktopShortcut: () => {},
    },
    speechQueue: {
      enqueueSpeech: () => {},
      getSpeechStats: () => ({ queued: 0, isSpeaking: false, totalSpoken: 0 }),
    },
  };
}

describe("F4: Modular Router, Static Cache, Security & DI Lifecycle", () => {
  let tmpDir;
  let indexFile;
  let app;
  let mocks;
  let bus;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m1-api-"));
    indexFile = path.join(tmpDir, "index.html");
    fs.writeFileSync(indexFile, "<html><body>ARGUS v1</body></html>", "utf8");

    mocks = createMockServices();
    bus = new ArgusEventBus({ keepAliveMs: 60000 });
    app = createApp({
      baseDir: tmpDir,
      dataDir: tmpDir,
      indexFile,
      port: 0,
      eventBus: bus,
      systemMonitor: mocks.systemMonitor,
      automation: mocks.automation,
      speechQueue: mocks.speechQueue,
      enableAutoStart: false,
      enableBackgroundTimers: false,
      enableDesktopShortcut: false,
      enableInstanceLock: true,
    });
    await app.start();
  });

  afterEach(async () => {
    if (app) await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("static-cache serves index.html, caches by mtimeMs, and reloads on update", async () => {
    const port = app.getPort();
    const res1 = await httpReq(port, "GET", "/");
    assert.equal(res1.status, 200);
    assert.match(res1.text, /ARGUS v1/);

    const arch1 = await httpReq(port, "GET", "/api/architecture");
    assert.equal(arch1.status, 200);
    assert.equal(arch1.json.staticCache.misses, 1);
    assert.equal(arch1.json.staticCache.hits, 0);

    const res2 = await httpReq(port, "GET", "/");
    assert.equal(res2.status, 200);
    const arch2 = await httpReq(port, "GET", "/api/architecture");
    assert.equal(arch2.json.staticCache.hits, 1);

    // Update file content and bump mtime explicitly
    fs.writeFileSync(indexFile, "<html><body>ARGUS v2 updated</body></html>", "utf8");
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(indexFile, future, future);

    const res3 = await httpReq(port, "GET", "/");
    assert.equal(res3.status, 200);
    assert.match(res3.text, /ARGUS v2 updated/);

    // Missing file returns 500 gracefully
    fs.unlinkSync(indexFile);
    const res4 = await httpReq(port, "GET", "/");
    assert.equal(res4.status, 500);
  });

  it("preserves all existing API endpoints with backward-compatible payloads", async () => {
    const port = app.getPort();

    const status = await httpReq(port, "GET", "/api/status");
    assert.equal(status.status, 200);
    assert.equal(status.json.ok, true);
    assert.equal(status.json.hostname, "TEST-HOST");

    const procs = await httpReq(port, "GET", "/api/processes?fresh=1");
    assert.equal(procs.status, 200);
    assert.equal(procs.json.processes[0].name, "node");

    // Empty-body POSTs from index.html
    assert.equal((await httpReq(port, "POST", "/api/ram-boost")).status, 200);
    assert.equal((await httpReq(port, "POST", "/api/cool-down")).status, 200);
    assert.equal((await httpReq(port, "POST", "/api/notes/clipboard")).json.ok, true);
    assert.equal((await httpReq(port, "POST", "/api/downloads")).json.ok, true);

    assert.equal((await httpReq(port, "GET", "/api/downloads")).status, 200);
    assert.equal((await httpReq(port, "GET", "/api/proactive?refresh=1")).status, 200);
    assert.equal((await httpReq(port, "GET", "/api/twin")).status, 200);
    assert.equal((await httpReq(port, "POST", "/api/twin", { roastMode: false })).json.ok, true);
    assert.equal((await httpReq(port, "GET", "/api/ai-config")).status, 200);
    assert.equal((await httpReq(port, "POST", "/api/ai-config", { provider: "ollama" })).json.ok, true);
    assert.equal((await httpReq(port, "POST", "/api/chat", { message: "durum", speak: false })).json.ok, true);
    assert.equal((await httpReq(port, "POST", "/api/command", { command: "durum" })).json.ok, true);
    assert.equal((await httpReq(port, "POST", "/api/run", { action: "self_check" })).json.ok, true);
    assert.equal((await httpReq(port, "GET", "/api/autostart")).status, 200);
    assert.equal((await httpReq(port, "POST", "/api/autostart", { enabled: true })).json.enabled, true);

    const plugRes = await httpReq(port, "POST", "/api/plugins", { name: "Test Mod", urls: ["https://example.com"] });
    assert.equal(plugRes.status, 201);
    const plugId = plugRes.json.plugin.id;
    assert.equal((await httpReq(port, "POST", "/api/plugins/run", { id: plugId })).status, 200);
    assert.equal((await httpReq(port, "DELETE", `/api/plugins?id=${plugId}`)).status, 200);

    // Trader strategy & sideways backtest endpoints
    assert.equal(status.json.trader.strategyMode, "auto");
    assert.ok(status.json.trader.regimeSummary);
    const stratRes = await httpReq(port, "POST", "/api/trader", { action: "set_strategy", strategyMode: "grid" });
    assert.equal(stratRes.status, 200);
    assert.equal(stratRes.json.strategyMode, "grid");
    const btRes = await httpReq(port, "POST", "/api/trader", { action: "backtest", symbol: "DOGETRY" });
    assert.equal(btRes.status, 200);
    assert.equal(btRes.json.ok, true);
    assert.ok(btRes.json.netPnl > btRes.json.baselineComparison.netPnl);
    assert.equal((await httpReq(port, "POST", "/api/run", { action: "trader_set_strategy", strategyMode: "auto" })).json.ok, true);
    assert.equal((await httpReq(port, "POST", "/api/run", { action: "trader_backtest", symbol: "DOGETRY" })).json.ok, true);
  });

  it("enforces 400 malformed JSON, 413 >1MB body, 405 wrong method, 404 unknown route, and 500 error boundary", async () => {
    const port = app.getPort();

    const badJson = await httpReq(port, "POST", "/api/notes", "{bad json", { "Content-Type": "application/json" });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.ok, false);

    const arrJson = await httpReq(port, "POST", "/api/notes", "[1,2,3]", { "Content-Type": "application/json" });
    assert.equal(arrJson.status, 400);

    const oversized = "x".repeat(1024 * 1024 + 512);
    const tooLarge = await httpReq(port, "POST", "/api/notes", JSON.stringify({ text: oversized }));
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.json.ok, false);

    const wrongMethod = await httpReq(port, "PUT", "/api/notes", {});
    assert.equal(wrongMethod.status, 405);
    assert.match(wrongMethod.headers.allow, /GET/);
    assert.match(wrongMethod.headers.allow, /POST/);
    assert.match(wrongMethod.headers.allow, /DELETE/);

    const optRes = await httpReq(port, "OPTIONS", "/api/notes");
    assert.equal(optRes.status, 204);
    assert.ok(optRes.headers.allow);

    const notFound = await httpReq(port, "GET", "/api/does-not-exist");
    assert.equal(notFound.status, 404);
    assert.equal(notFound.json.ok, false);

    // Inject throwing dependency to verify 500 outer error boundary
    mocks.systemMonitor.getTopRamProcesses = async () => {
      throw new Error("Simulated crash");
    };
    const err500 = await httpReq(port, "GET", "/api/processes");
    assert.equal(err500.status, 500);
    assert.equal(err500.json.ok, false);
    assert.match(err500.json.error, /Simulated crash/);
  });

  it("validates notes, alarms, plugins, and run payloads strictly", async () => {
    const port = app.getPort();

    assert.equal((await httpReq(port, "POST", "/api/notes", { text: "   " })).status, 400);
    const note201 = await httpReq(port, "POST", "/api/notes", { text: "Valid note" });
    assert.equal(note201.status, 201);
    assert.equal(note201.json.note.text, "Valid note");
    assert.equal((await httpReq(port, "DELETE", "/api/notes?id=unknown")).status, 404);
    assert.equal((await httpReq(port, "DELETE", `/api/notes?id=${note201.json.note.id}`)).status, 200);

    assert.equal((await httpReq(port, "POST", "/api/alarms", { type: "daily", time: "99:99" })).status, 400);
    assert.equal((await httpReq(port, "POST", "/api/alarms", { type: "countdown", minutes: -5 })).status, 400);
    const alm201 = await httpReq(port, "POST", "/api/alarms", { type: "daily", time: "07:30", label: "Test" });
    assert.equal(alm201.status, 201);
    const almId = alm201.json.alarm.id;

    assert.equal((await httpReq(port, "PATCH", "/api/alarms", { id: "missing_id" })).status, 404);
    const toggled = await httpReq(port, "PATCH", "/api/alarms", { id: almId });
    assert.equal(toggled.status, 200);
    assert.equal(toggled.json.alarm.enabled, false);
    assert.equal((await httpReq(port, "DELETE", `/api/alarms?id=${almId}`)).status, 200);

    assert.equal((await httpReq(port, "POST", "/api/plugins", { name: "   " })).status, 400);
    assert.equal((await httpReq(port, "POST", "/api/plugins/run", { id: "missing" })).status, 404);
    assert.equal((await httpReq(port, "POST", "/api/run", { action: "unknown_op" })).status, 400);
  });

  it("streams SSE retry: 5000, connected, and live notes_updated events", async () => {
    const port = app.getPort();

    const received = [];
    await new Promise((resolve, reject) => {
      const req = http.get(
        {
          hostname: "127.0.0.1",
          port,
          path: "/api/stream",
          agent: false,
          headers: { Origin: `http://127.0.0.1:${port}` },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.equal(res.headers["access-control-allow-origin"], `http://127.0.0.1:${port}`);

          let buffer = "";
          let triggeredNote = false;
          res.on("data", (chunk) => {
            buffer += chunk.toString("utf8");
            if (buffer.includes("event: connected") && !triggeredNote) {
              triggeredNote = true;
              received.push(buffer);
              httpReq(port, "POST", "/api/notes", { text: "SSE live note" }).catch(reject);
            }
            if (buffer.includes("event: notes_updated")) {
              received.push(buffer);
              req.destroy();
              resolve();
            }
          });
        }
      );
      req.on("error", (err) => {
        if (err.code !== "ECONNRESET") reject(err);
      });
    });

    const combined = received.join("");
    assert.match(combined, /retry: 5000/);
    assert.match(combined, /event: connected/);
    assert.match(combined, /event: notes_updated/);
    assert.match(combined, /SSE live note/);

    // Allow close event to propagate
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(bus.getStats().activeSseClients, 0);
  });

  it("enforces Origin guard (403) and optional LAN PIN (401) while keeping localhost seamless by default", async () => {
    const port = app.getPort();

    // Foreign Origin blocked
    const csrfRes = await httpReq(
      port,
      "POST",
      "/api/notes",
      { text: "csrf" },
      { Origin: "https://evil.example" }
    );
    assert.equal(csrfRes.status, 403);

    // Enable LAN PIN (requireLocalhostAuth: false -> localhost stays seamless)
    const enableRes = await httpReq(port, "POST", "/api/security", {
      action: "enable",
      pin: "1234",
      requireLocalhostAuth: false,
    });
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.json.lanLockEnabled, true);
    assert.equal((await httpReq(port, "POST", "/api/notes", { text: "local ok" })).status, 201);

    // Enable requireLocalhostAuth -> requires PIN or token
    await httpReq(port, "POST", "/api/security", {
      action: "enable",
      requireLocalhostAuth: true,
    });
    assert.equal((await httpReq(port, "POST", "/api/notes", { text: "blocked" })).status, 401);

    const verifyBad = await httpReq(port, "POST", "/api/security", { action: "verify", pin: "9999" });
    assert.equal(verifyBad.status, 401);

    const verifyOk = await httpReq(port, "POST", "/api/security", { action: "verify", pin: "1234" });
    assert.equal(verifyOk.status, 200);
    assert.ok(verifyOk.json.token);

    const withToken = await httpReq(
      port,
      "POST",
      "/api/notes",
      { text: "token ok" },
      { Authorization: `Bearer ${verifyOk.json.token}` }
    );
    assert.equal(withToken.status, 201);

    // Direct unit check on simulated non-localhost LAN client
    const guard = createSecurityGuard({ initialConfig: { lanLockEnabled: true, pin: "4321" } });
    const lanUnauth = guard.authorizeRequest(
      { method: "POST", headers: { host: "192.168.1.10:4545" }, socket: { remoteAddress: "192.168.1.55" } },
      "/api/notes"
    );
    assert.equal(lanUnauth.ok, false);
    assert.equal(lanUnauth.status, 401);

    const lanAuth = guard.authorizeRequest(
      {
        method: "POST",
        headers: { host: "192.168.1.10:4545", "x-argus-pin": "4321" },
        socket: { remoteAddress: "192.168.1.55" },
      },
      "/api/notes"
    );
    assert.equal(lanAuth.ok, true);
  });

  it("blocks duplicate instance startup via lockfile without corrupting dataDir", async () => {
    const app2 = createApp({
      baseDir: tmpDir,
      dataDir: tmpDir,
      indexFile,
      port: 0,
      enableAutoStart: false,
      enableBackgroundTimers: false,
      enableDesktopShortcut: false,
      enableInstanceLock: true,
    });

    try {
      await assert.rejects(() => app2.start(), (err) => err.code === "EINSTANCE_LOCKED");
    } finally {
      await app2.stop();
    }
  });
});
