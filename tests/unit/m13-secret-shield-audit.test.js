"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { redactSecrets } = require("../../src/ai/secret-shield");
const { buildEntry, verifyChain, createAuditLog, GENESIS_HASH } = require("../../src/core/audit-log");
const { createAiBrain } = require("../../src/ai/brain");
const storage = require("../../src/core/storage");

const FAKE = {
  google: "AIza" + "S".repeat(35),
  openai: "sk-proj-" + "a1".repeat(12),
  groq: "gsk_" + "b2".repeat(12),
  github: "ghp_" + "c3".repeat(18),
  aws: "AKIA" + "ABCDEFGHIJKLMNOP",
  pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK\n-----END RSA PRIVATE KEY-----",
};

describe("M13 secret shield", () => {
  it("removes known key formats and the app's own keys by value", () => {
    const text = `g=${FAKE.google} o=${FAKE.openai} q=${FAKE.groq} h=${FAKE.github} a=${FAKE.aws}\n${FAKE.pem} own=my-own-key-123`;
    const r = redactSecrets(text, ["my-own-key-123", "short"]);
    for (const v of [...Object.values(FAKE), "my-own-key-123"]) assert.ok(!r.text.includes(v), v.slice(0, 8));
    assert.equal(r.count, 7);
    assert.ok(r.text.includes("[GİZLİ:app_key]"));
    assert.ok(r.kinds.includes("private_key"));
    assert.equal(redactSecrets("Yarın 09:00 toplantı", ["short"]).count, 0, "short known values are ignored");
  });

  it("brain never sends a secret to the cloud provider (history, message, persona)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m13-"));
    const ownKey = "xai-" + "Z9".repeat(15);
    const sentBodies = [];
    const fetchFn = async (_url, opts) => {
      sentBodies.push(String(opts.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"reply":"tamam","actions":[]}' } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const prevKey = process.env.XAI_API_KEY;
    process.env.XAI_API_KEY = ownKey;
    try {
      const brain = createAiBrain({
        baseDir: tmpDir,
        getLiveContextSummary: () => ({ now: "x", hostname: "h", ramUsedPct: 1, freeGb: 1, totalGb: 2, activeAlarmsCount: 0, downloadsCount: 0, downloadsMb: 0, pluginsCount: 0 }),
        executeCodeword: () => null,
        handleNaturalCommand: async () => ({ ok: false }),
        fetchFn,
      });
      brain.updateAiConfig({ provider: "grok" });
      brain.pushChatHistory(`eski mesaj ${FAKE.github}`, "ok");
      const res = await brain.callAiBrain(`panodaki şunu özetle: ${FAKE.openai} ve ${ownKey}`);
      assert.equal(res.reply, "tamam");
      assert.equal(res.secretsRedacted, 3);
      assert.equal(sentBodies.length, 1);
      for (const v of [FAKE.github, FAKE.openai]) assert.ok(!sentBodies[0].includes(v));
      // The key itself still travels in the Authorization header, never inside the prompt.
      assert.ok(!sentBodies[0].includes(ownKey));
    } finally {
      if (prevKey === undefined) delete process.env.XAI_API_KEY;
      else process.env.XAI_API_KEY = prevKey;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("M13 tamper-evident audit log", () => {
  const events = [
    { tool: "self_check", decision: "executed", reason: "read_only" },
    { tool: "open_url", decision: "pending", reason: "untrusted_source_approval_required", args: { url: "https://x.example" } },
    { tool: "lock_screen", decision: "executed", reason: "human_approved" },
  ];
  function chain() {
    const c = [];
    events.forEach((e, i) => c.push(buildEntry(c[i - 1], e, 1_700_000_000_000 + i)));
    return c;
  }

  it("links entries and stores args only as a hash", () => {
    const c = chain();
    assert.equal(c[0].prevHash, GENESIS_HASH);
    assert.equal(c[1].prevHash, c[0].hash);
    assert.ok(!JSON.stringify(c).includes("x.example"));
    assert.deepEqual(verifyChain(c), { ok: true, length: 3, brokenAt: null });
  });

  it("detects an edited, re-hashed or deleted entry", () => {
    const edited = chain();
    edited[1] = { ...edited[1], decision: "executed" };
    assert.equal(verifyChain(edited).brokenAt, 2);

    const rehashed = chain();
    rehashed[1] = buildEntry(rehashed[0], { ...events[1], decision: "executed" }, 1_700_000_000_001);
    assert.equal(verifyChain(rehashed).brokenAt, 3, "rewriting one hash breaks the next link");

    const deleted = chain();
    deleted.splice(1, 1);
    assert.equal(verifyChain(deleted).ok, false);
  });

  it("persists across restarts and keeps verifying", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m13a-"));
    const file = path.join(tmpDir, "audit-log.json");
    try {
      const log1 = createAuditLog({ filePath: file, storage });
      for (const e of events) log1.append(e);
      await storage.flushWriteQueues();
      const log2 = createAuditLog({ filePath: file, storage });
      log2.append({ tool: "save_note", decision: "executed", reason: "trusted_source" });
      assert.deepEqual(log2.verify(), { ok: true, length: 4, brokenAt: null });
      const capped = createAuditLog({ maxEntries: 2 });
      for (const e of events) capped.append(e);
      assert.equal(capped.list().length, 2);
      assert.equal(capped.verify().ok, true, "capped log verifies from its oldest kept entry");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
