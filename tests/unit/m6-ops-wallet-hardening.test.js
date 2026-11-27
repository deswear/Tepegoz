"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { createApp, resolveBindHost } = require("../../server");
const automation = require("../../src/services/automation");
const { createAgentOps, parseSafeCommand } = require("../../src/services/agent-ops");
const {
  validateDisjointSlices,
  enforceWorkerReadOnlyTools,
  verifyNumberTraceability,
  runNeonOrchestration,
} = require("../../src/ai/neon-orchestrator");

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

describe("M6: Host Binding, Windows Hook Gating, Weekly Report Wallet, Agent-Ops & Neon Orchestrator Hardening", () => {
  let tmpDir;
  let indexFile;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m6-hardening-"));
    indexFile = path.join(tmpDir, "index.html");
    fs.writeFileSync(indexFile, "<html><body>ARGUS M6</body></html>", "utf8");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("honors ARGUS_HOST and ARGUS_LAN while defaulting to 127.0.0.1 loopback", async () => {
    assert.equal(resolveBindHost({}, {}), "127.0.0.1");
    assert.equal(resolveBindHost({}, { ARGUS_HOST: "0.0.0.0" }), "0.0.0.0");
    assert.equal(resolveBindHost({}, { ARGUS_LAN: "1" }), "0.0.0.0");
    assert.equal(resolveBindHost({}, { ARGUS_HOST: "127.0.0.1", ARGUS_LAN: "1" }), "127.0.0.1");
    assert.equal(resolveBindHost({ host: "127.0.0.1" }, { ARGUS_HOST: "0.0.0.0" }), "127.0.0.1");

    const prevHost = process.env.ARGUS_HOST;
    const prevLan = process.env.ARGUS_LAN;
    try {
      // 1. Default binding when neither ARGUS_HOST nor ARGUS_LAN is set -> 127.0.0.1
      delete process.env.ARGUS_HOST;
      delete process.env.ARGUS_LAN;
      const appDefault = createApp({
        baseDir: tmpDir,
        dataDir: tmpDir,
        indexFile,
        port: 0,
        enableAutoStart: false,
        enableBackgroundTimers: false,
        enableDesktopShortcut: false,
        enableInstanceLock: false,
      });
      await appDefault.start();
      try {
        assert.equal(appDefault.getHost(), "127.0.0.1");
        assert.equal(appDefault.server.address().address, "127.0.0.1");
      } finally {
        await appDefault.stop();
      }

      // 2. ARGUS_HOST=0.0.0.0 override (as configured in render.yaml) -> 0.0.0.0
      process.env.ARGUS_HOST = "0.0.0.0";
      const appOverride = createApp({
        baseDir: tmpDir,
        dataDir: tmpDir,
        indexFile,
        port: 0,
        enableAutoStart: false,
        enableBackgroundTimers: false,
        enableDesktopShortcut: false,
        enableInstanceLock: false,
      });
      await appOverride.start();
      try {
        assert.equal(appOverride.getHost(), "0.0.0.0");
        assert.equal(appOverride.server.address().address, "0.0.0.0");
      } finally {
        await appOverride.stop();
      }

      // 3. ARGUS_LAN=1 without ARGUS_HOST -> 0.0.0.0
      delete process.env.ARGUS_HOST;
      process.env.ARGUS_LAN = "1";
      const appLan = createApp({
        baseDir: tmpDir,
        dataDir: tmpDir,
        indexFile,
        port: 0,
        enableAutoStart: false,
        enableBackgroundTimers: false,
        enableDesktopShortcut: false,
        enableInstanceLock: false,
      });
      await appLan.start();
      try {
        assert.equal(appLan.getHost(), "0.0.0.0");
        assert.equal(appLan.server.address().address, "0.0.0.0");
      } finally {
        await appLan.stop();
      }
    } finally {
      if (prevHost === undefined) delete process.env.ARGUS_HOST;
      else process.env.ARGUS_HOST = prevHost;
      if (prevLan === undefined) delete process.env.ARGUS_LAN;
      else process.env.ARGUS_LAN = prevLan;
    }
  });

  it("gates Windows-only autostart and desktop shortcut hooks on non-Windows platforms", async () => {
    assert.equal(automation.isAutoStartEnabled({ platform: "linux" }), false);
    const autoRes = automation.setAutoStart(true, path.join(tmpDir, "Baslat-Jarvis.bat"), null, {
      platform: "linux",
    });
    assert.equal(autoRes.ok, false);
    assert.equal(autoRes.enabled, false);
    assert.equal(autoRes.skipped, true);
    assert.equal(autoRes.reason, "windows_only");

    const shortcutRes = automation.ensureDesktopShortcut(4545, { platform: "linux" });
    assert.equal(shortcutRes.ok, false);
    assert.equal(shortcutRes.skipped, true);
    assert.equal(shortcutRes.reason, "windows_only");

    if (process.platform !== "win32") {
      assert.equal(automation.isAutoStartEnabled(), false);
      const nativeAutoRes = automation.setAutoStart(true, path.join(tmpDir, "Baslat-Jarvis.bat"));
      assert.equal(nativeAutoRes.skipped, true);
      assert.equal(fs.existsSync(automation.STARTUP_CMD_PATH), false);

      let setAutoStartCalled = false;
      let ensureShortcutCalled = false;
      const prevNoAuto = process.env.ARGUS_NO_AUTOSTART;
      const prevNoShortcut = process.env.ARGUS_DISABLE_SHORTCUT;
      delete process.env.ARGUS_NO_AUTOSTART;
      delete process.env.ARGUS_DISABLE_SHORTCUT;
      const spyApp = createApp({
        baseDir: tmpDir,
        dataDir: tmpDir,
        indexFile,
        port: 0,
        enableBackgroundTimers: false,
        enableInstanceLock: false,
        automation: {
          ...automation,
          isAutoStartEnabled: () => false,
          setAutoStart: () => {
            setAutoStartCalled = true;
            return { ok: true, enabled: true };
          },
          ensureDesktopShortcut: () => {
            ensureShortcutCalled = true;
          },
        },
      });
      try {
        await spyApp.start();
        assert.equal(setAutoStartCalled, false);
        assert.equal(ensureShortcutCalled, false);
      } finally {
        await spyApp.stop();
        if (prevNoAuto === undefined) delete process.env.ARGUS_NO_AUTOSTART;
        else process.env.ARGUS_NO_AUTOSTART = prevNoAuto;
        if (prevNoShortcut === undefined) delete process.env.ARGUS_DISABLE_SHORTCUT;
        else process.env.ARGUS_DISABLE_SHORTCUT = prevNoShortcut;
      }
    }
  });

  it("run_weekly_report reads paper wallet TRY balance (5000 TL) accurately with traceability", async () => {
    const prevKey = process.env.BINANCE_API_KEY;
    const prevSecret = process.env.BINANCE_API_SECRET;
    delete process.env.BINANCE_API_KEY;
    delete process.env.BINANCE_API_SECRET;

    const app = createApp({
      baseDir: tmpDir,
      dataDir: tmpDir,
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
      const res = await httpReq(port, "POST", "/api/run", { action: "run_weekly_report" });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.match(res.json.message, /5000 TL/);
      assert.match(res.json.data.report, /5000 TL/);
      assert.equal(res.json.data.traceability.ok, true);
      const traderTrace = res.json.data.traceability.validTraces.find((t) => t.metric === "trader_cash_try");
      assert.ok(traderTrace, "Expected trader_cash_try trace in weekly report");
      assert.equal(traderTrace.value, "5000");
      assert.equal(traderTrace.source, "trader.json");
    } finally {
      await app.stop();
      if (prevKey === undefined) delete process.env.BINANCE_API_KEY;
      else process.env.BINANCE_API_KEY = prevKey;
      if (prevSecret === undefined) delete process.env.BINANCE_API_SECRET;
      else process.env.BINANCE_API_SECRET = prevSecret;
    }
  });

  it("agent-ops restricts git branch to read-only flags and blocks git diff/log --output", async () => {
    // Allowed read-only git branch & diff commands
    for (const allowedCmd of [
      "git branch",
      "git branch --show-current",
      "git branch -a",
      "git branch --all",
      "git branch -l",
      "git branch --list",
      "git branch -v",
      "git branch -vv",
      "git branch -r",
      "git branch --remotes",
      "git branch -a -v",
      "git diff --stat",
      "git diff --name-only",
      "git log -n 5 --oneline",
    ]) {
      const parsed = parseSafeCommand(allowedCmd);
      assert.equal(parsed.ok, true, `Expected allowed command: ${allowedCmd} (${parsed.error || ""})`);
    }

    // Blocked mutating git branch flags, positional branch creation, and git diff/log --output
    for (const blockedCmd of [
      "git branch -d feature",
      "git branch -D master",
      "git branch -m old new",
      "git branch -M old new",
      "git branch -c src dst",
      "git branch -C src dst",
      "git branch --delete feature",
      "git branch --move old new",
      "git branch --copy src dst",
      "git branch new-branch",
      "git branch -a new-branch",
      "git branch --force main",
      "git diff --output /tmp/leaked.patch",
      "git diff --output=/tmp/leaked.patch",
      "git diff --stat --output=/tmp/leaked.patch",
      "git log --output=/tmp/leaked.log",
    ]) {
      const parsed = parseSafeCommand(blockedCmd);
      assert.equal(parsed.ok, false, `Expected blocked command: ${blockedCmd}`);
    }

    const ops = createAgentOps({ addAutopilotLog() {}, eventBus: { broadcast() {} } });
    const prevOps = process.env.ARGUS_AGENT_OPS;
    process.env.ARGUS_AGENT_OPS = "1";
    try {
      const branchDel = await ops.runSafeCommand("git branch -D master");
      assert.equal(branchDel.ok, false);
      assert.equal(branchDel.blocked, true);

      const diffOut = await ops.runSafeCommand("git diff --output=/tmp/out.patch");
      assert.equal(diffOut.ok, false);
      assert.equal(diffOut.blocked, true);

      const diffOutSpaced = await ops.runSafeCommand("git diff --output /tmp/out.patch");
      assert.equal(diffOutSpaced.ok, false);
      assert.equal(diffOutSpaced.blocked, true);

      const branchCurrent = await ops.runSafeCommand("git branch --show-current");
      assert.equal(branchCurrent.ok, true);
      assert.ok(branchCurrent.message.length > 0);
    } finally {
      if (prevOps === undefined) delete process.env.ARGUS_AGENT_OPS;
      else process.env.ARGUS_AGENT_OPS = prevOps;
    }
  });

  it("neon-orchestrator enforces disjoint slices, read-only worker tools, number traceability, and humanApproved outbound release", async () => {
    // 1. validateDisjointSlices overlap rejection & valid pass
    assert.equal(validateDisjointSlices([]).ok, false);
    const overlap = validateDisjointSlices([
      { id: "slice_a", files: ["notes.json", "trader.json"] },
      { id: "slice_b", files: ["trader.json", "alarms.json"] },
    ]);
    assert.equal(overlap.ok, false);
    assert.equal(overlap.conflicts.length, 1);
    assert.deepEqual(overlap.conflicts[0], {
      file: "trader.json",
      firstSlice: "slice_a",
      secondSlice: "slice_b",
    });

    const disjointOk = validateDisjointSlices([
      { id: "slice_a", files: ["notes.json"] },
      { id: "slice_b", files: ["trader.json"] },
    ]);
    assert.equal(disjointOk.ok, true);
    assert.deepEqual(disjointOk.conflicts, []);

    const orchOverlap = await runNeonOrchestration({
      workOrder: { job: "overlap test", inputs: [{ id: "trader.json", source: "trader.json", content: "5000" }] },
      slices: [
        { id: "s1", files: ["trader.json"], tools: ["trader_status"], traces: [] },
        { id: "s2", files: ["trader.json"], tools: ["trader_status"], traces: [] },
      ],
    });
    assert.equal(orchOverlap.ok, false);
    assert.equal(orchOverlap.stage, "slice_validation");
    assert.equal(orchOverlap.conflicts.length, 1);

    // 2. enforceWorkerReadOnlyTools rejects mutating/outbound/unknown tools
    const readOnlyCheck = enforceWorkerReadOnlyTools(["trader_status", "osint_search", { tool: "ops_check_url" }]);
    assert.equal(readOnlyCheck.ok, true);
    assert.deepEqual(readOnlyCheck.blocked, []);

    const mutatingCheck = enforceWorkerReadOnlyTools([
      "trader_status",
      "trader_buy",
      "ops_run_command",
      { tool: "lock_screen" },
      "unknown_custom_tool",
    ]);
    assert.equal(mutatingCheck.ok, false);
    assert.deepEqual(mutatingCheck.allowed, ["trader_status"]);
    assert.deepEqual(mutatingCheck.blocked, ["trader_buy", "ops_run_command", "lock_screen", "unknown_custom_tool"]);

    const orchMutatingSlice = await runNeonOrchestration({
      workOrder: { job: "worker tool check", inputs: [{ id: "f1", source: "f1", content: "10" }] },
      slices: [{ id: "s_bad", files: ["f1"], tools: ["trader_buy"], traces: [] }],
    });
    assert.equal(orchMutatingSlice.ok, false);
    assert.equal(orchMutatingSlice.stage, "worker_slices");
    assert.deepEqual(orchMutatingSlice.sliceResults[0].blockedTools, ["trader_buy"]);

    const orchMutatingWorkerOutput = await runNeonOrchestration({
      workOrder: { job: "worker output check", inputs: [{ id: "f1", source: "f1", content: "10" }] },
      slices: [{ id: "s_sneaky", files: ["f1"], tools: ["trader_status"] }],
      workerFn: async () => ({
        result: "done",
        traces: [{ value: "10", source: "f1" }],
        actions: [{ tool: "trader_sell", args: { symbol: "DOGETRY" } }],
      }),
    });
    assert.equal(orchMutatingWorkerOutput.ok, false);
    assert.equal(orchMutatingWorkerOutput.stage, "worker_slices");
    assert.deepEqual(orchMutatingWorkerOutput.sliceResults[0].blockedTools, ["trader_sell"]);

    // 3. verifyNumberTraceability rejects orphan/untraced numbers
    const traceBad = verifyNumberTraceability({
      reportText: "Balance is 9999",
      traces: [
        { value: "5000", source: "trader.json", metric: "cash" },
        { value: "9999", source: "hallucinated.json", metric: "fake" },
        { value: "42", source: "" },
      ],
      inputFiles: [{ id: "trader.json", source: "trader.json" }],
    });
    assert.equal(traceBad.ok, false);
    assert.equal(traceBad.tracedCount, 1);
    assert.equal(traceBad.orphanTraces.length, 2);
    assert.equal(traceBad.orphanTraces[0].reason, "source_not_in_inputs");

    const traceGood = verifyNumberTraceability({
      reportText: "Balance is 5000",
      traces: [{ value: "5000", source: "trader.json", metric: "cash" }],
      inputFiles: [{ id: "trader.json", source: "trader.json" }],
    });
    assert.equal(traceGood.ok, true);
    assert.equal(traceGood.tracedCount, 1);
    assert.deepEqual(traceGood.orphanTraces, []);

    const orchOrphan = await runNeonOrchestration({
      workOrder: {
        job: "traceability test",
        inputs: [{ id: "trader.json", source: "trader.json", content: "Kasa 5000 TL" }],
      },
      slices: [
        {
          id: "s1",
          files: ["trader.json"],
          tools: ["trader_status"],
          mockResult: "Kasa 9999 TL",
          traces: [{ value: "9999", source: "made_up.json", metric: "cash" }],
        },
      ],
    });
    assert.equal(orchOrphan.ok, false);
    assert.equal(orchOrphan.stage, "traceability_gate");
    assert.equal(orchOrphan.traceability.ok, false);
    assert.equal(orchOrphan.traceability.orphanTraces.length, 1);

    // 4. humanApproved: false holds outbound actions; humanApproved: true releases pending actions
    const baseSpec = {
      workOrder: {
        job: "rebalance report",
        inputs: [{ id: "trader.json", source: "trader.json", content: "Kasa: 5000 TL" }],
        requireHumanApprovalForOutbound: true,
      },
      slices: [
        {
          id: "s_trader",
          files: ["trader.json"],
          tools: ["trader_status"],
          mockResult: "Kasa: 5000 TL",
          traces: [{ value: "5000", source: "trader.json", metric: "trader_cash_try" }],
        },
      ],
      synthesizerFn: async () => ({
        report: "Kasa 5000 TL olarak doğrulandı.",
        outboundActions: [{ tool: "trader_buy", args: { symbol: "DOGETRY", amount: 100 } }],
      }),
    };

    const held = await runNeonOrchestration({ ...baseSpec, humanApproved: false });
    assert.equal(held.ok, true);
    assert.equal(held.oneDoorOut.gateActive, true);
    assert.equal(held.oneDoorOut.approvalRequired, true);
    assert.equal(held.oneDoorOut.humanApproved, false);
    assert.equal(held.oneDoorOut.releasedActions.length, 0);
    assert.equal(held.oneDoorOut.pendingOutboundActions.length, 1);

    const released = await runNeonOrchestration({ ...baseSpec, humanApproved: true });
    assert.equal(released.ok, true);
    assert.equal(released.oneDoorOut.gateActive, true);
    assert.equal(released.oneDoorOut.approvalRequired, false);
    assert.equal(released.oneDoorOut.humanApproved, true);
    assert.equal(released.oneDoorOut.pendingOutboundActions.length, 0);
    assert.deepEqual(released.oneDoorOut.releasedActions, [
      { tool: "trader_buy", args: { symbol: "DOGETRY", amount: 100 } },
    ]);
  });
});
