"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { createApp } = require("../../server");
const { ArgusEventBus } = require("../../src/core/event-bus");

function httpReq(port, method, reqPath, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const headers = payload
      ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
      : {};
    const req = http.request(
      { hostname: "127.0.0.1", port, path: reqPath, method, agent: false, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch { json = null; }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function withApp(dataDir, fn) {
  const indexFile = path.join(dataDir, "index.html");
  if (!fs.existsSync(indexFile)) fs.writeFileSync(indexFile, "<html></html>");
  const app = createApp({
    baseDir: dataDir,
    dataDir,
    indexFile,
    port: 0,
    host: "127.0.0.1",
    eventBus: new ArgusEventBus({ keepAliveMs: 60000 }),
    enableAutoStart: false,
    enableBackgroundTimers: false,
    enableDesktopShortcut: false,
    enableInstanceLock: false,
  });
  await app.start();
  try {
    await fn(app.getPort());
  } finally {
    await app.stop();
  }
}

describe("M21: tasks persist on disk", () => {
  it("rejects an empty task and keeps the list across a restart", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m21-tasks-"));
    try {
      await withApp(dataDir, async (port) => {
        assert.equal((await httpReq(port, "POST", "/api/tasks", { text: "   " })).status, 400);
        const created = await httpReq(port, "POST", "/api/tasks", { text: "Su iç" });
        assert.equal(created.status, 201);
        assert.equal(created.json.task.text, "Su iç");
        assert.equal(created.json.task.done, false);
        const toggled = await httpReq(port, "PATCH", "/api/tasks", { id: created.json.task.id });
        assert.equal(toggled.status, 200);
        assert.equal(toggled.json.task.done, true);
      });

      await withApp(dataDir, async (port) => {
        const listed = await httpReq(port, "GET", "/api/tasks");
        assert.equal(listed.status, 200);
        assert.equal(listed.json.tasks.length, 1);
        assert.equal(listed.json.tasks[0].text, "Su iç");
        assert.equal(listed.json.tasks[0].done, true);
        const removed = await httpReq(port, "DELETE", `/api/tasks?id=${encodeURIComponent(listed.json.tasks[0].id)}`);
        assert.equal(removed.status, 200);
        assert.equal(removed.json.tasks.length, 0);
      });
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
