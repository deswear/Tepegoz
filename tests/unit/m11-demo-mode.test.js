"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { isDemoAllowed } = require("../../src/api/router");
const { createApp } = require("../../server");

describe("M11 public demo mode (ARGUS_DEMO_MODE=1)", () => {
  it("allows only read-only GET APIs and pages", () => {
    assert.equal(isDemoAllowed("GET", "/"), true);
    assert.equal(isDemoAllowed("GET", "/api/status"), true);
    assert.equal(isDemoAllowed("GET", "/desktop"), false);
    assert.equal(isDemoAllowed("GET", "/widget"), false);
    assert.equal(isDemoAllowed("GET", "/api/trader"), false);
    assert.equal(isDemoAllowed("GET", "/api/trader/widget"), false);
    assert.equal(isDemoAllowed("GET", "/api/processes"), false);
    assert.equal(isDemoAllowed("GET", "/api/ai-config"), false);
    assert.equal(isDemoAllowed("GET", "/api/notes"), false);
    assert.equal(isDemoAllowed("POST", "/api/trader"), false);
    assert.equal(isDemoAllowed("POST", "/api/security"), false);
    assert.equal(isDemoAllowed("DELETE", "/api/notes"), false);
  });

  it("refuses writes over HTTP with 403 while reads still work", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m11-"));
    const prev = process.env.ARGUS_DEMO_MODE;
    process.env.ARGUS_DEMO_MODE = "1";
    let app;
    try {
      app = createApp({ dataDir: tmpDir, port: 0, host: "127.0.0.1", lockPath: path.join(tmpDir, ".lock") });
      await app.start();
      const port = app.server.address().port;
      const base = `http://127.0.0.1:${port}`;
      const read = await fetch(`${base}/api/status`);
      assert.equal(read.status, 200);
      const write = await fetch(`${base}/api/notes`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base },
        body: JSON.stringify({ text: "x" }),
      });
      assert.equal(write.status, 403);
      assert.equal((await write.json()).demo, true);
      const hostInfo = await fetch(`${base}/api/processes`);
      assert.equal(hostInfo.status, 403);
      const home = await (await fetch(`${base}/`)).text();
      assert.ok(home.includes("System Architecture"), "rest of the panel is still served");
      assert.ok(!home.includes("OTONOM TRADER"), "trader panel must be stripped in demo");
      const desk = await fetch(`${base}/desktop`, { redirect: "manual" });
      assert.equal(desk.status, 302);
      assert.equal(desk.headers.get("location"), "/");
      assert.equal((await fetch(`${base}/api/trader/widget`)).status, 403);
    } finally {
      if (prev === undefined) delete process.env.ARGUS_DEMO_MODE;
      else process.env.ARGUS_DEMO_MODE = prev;
      if (app) await app.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
