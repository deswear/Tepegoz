"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { createApp } = require("../../server");
const { createAiBrain } = require("../../src/ai/brain");
const { ArgusEventBus } = require("../../src/core/event-bus");

function httpGet(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: reqPath, method: "GET", agent: false },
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
    req.end();
  });
}

describe("M22: chat history survives a restart", () => {
  it("reloads the last turn from disk and serves it on GET /api/chat", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m22-chat-"));
    const indexFile = path.join(dataDir, "index.html");
    fs.writeFileSync(indexFile, "<html></html>");
    try {
      const first = createAiBrain({
        baseDir: dataDir,
        getLiveContextSummary: () => ({}),
        executeCodeword: () => null,
        handleNaturalCommand: async () => ({ ok: false }),
      });
      first.pushChatHistory("hava nasıl", "yerel cevap");
      assert.deepEqual(first.getChatHistory(), [
        { role: "user", content: "hava nasıl" },
        { role: "assistant", content: "yerel cevap" },
      ]);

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
        const res = await httpGet(app.getPort(), "/api/chat");
        assert.equal(res.status, 200);
        assert.equal(res.json.ok, true);
        assert.deepEqual(res.json.messages, [
          { role: "user", content: "hava nasıl" },
          { role: "assistant", content: "yerel cevap" },
        ]);
      } finally {
        await app.stop();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
