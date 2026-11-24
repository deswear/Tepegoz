const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const storage = require("../../src/core/storage");

describe("F3: Atomic Storage & Instance Lock", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m1-storage-"));
  });

  afterEach(async () => {
    await storage.flushWriteQueues();
    storage.releaseInstanceLock();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("readJson returns fallback (value or function) for missing files without creating disk files", () => {
    const missing = path.join(tmpDir, "missing.json");
    assert.deepEqual(storage.readJson(missing, []), []);
    assert.deepEqual(storage.readJson(missing, () => ({ ok: true })), { ok: true });
    assert.equal(fs.existsSync(missing), false);
  });

  it("writeJsonAtomic retains .bak of previous content and leaves no .tmp files", () => {
    const target = path.join(tmpDir, "alarms.json");
    assert.equal(storage.writeJsonAtomic(target, [{ id: "1" }]), true);
    assert.equal(fs.existsSync(`${target}.bak`), false);

    assert.equal(storage.writeJsonAtomic(target, [{ id: "2" }]), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), [{ id: "2" }]);
    assert.deepEqual(JSON.parse(fs.readFileSync(`${target}.bak`, "utf8")), [{ id: "1" }]);

    const leftoverTmp = fs.readdirSync(tmpDir).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftoverTmp, []);
  });

  it("readJson quarantines corrupt JSON and recovers atomically from valid .bak", () => {
    const target = path.join(tmpDir, "notes.json");
    storage.writeJsonAtomic(target, [{ id: "n1", text: "v1" }]);
    storage.writeJsonAtomic(target, [{ id: "n2", text: "v2" }]);

    // Corrupt primary file
    fs.writeFileSync(target, "{broken-json", "utf8");

    const recovered = storage.readJson(target, []);
    assert.deepEqual(recovered, [{ id: "n1", text: "v1" }]);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), [{ id: "n1", text: "v1" }]);

    const corruptFiles = fs.readdirSync(tmpDir).filter((f) => f.startsWith("notes.json.corrupt."));
    assert.equal(corruptFiles.length, 1);
    assert.equal(fs.readFileSync(path.join(tmpDir, corruptFiles[0]), "utf8"), "{broken-json");
  });

  it("readJson quarantines corrupt JSON without .bak and does NOT overwrite target with fallback", () => {
    const target = path.join(tmpDir, "bad.json");
    fs.writeFileSync(target, "NOT_JSON{{{", "utf8");

    const result = storage.readJson(target, []);
    assert.deepEqual(result, []);
    assert.equal(fs.existsSync(target), false);

    const corruptFiles = fs.readdirSync(tmpDir).filter((f) => f.startsWith("bad.json.corrupt."));
    assert.equal(corruptFiles.length, 1);
  });

  it("writeJsonAtomic throws on failure (directory target or unserializable) with no non-atomic fallback", () => {
    const dirTarget = path.join(tmpDir, "dir-as-file");
    fs.mkdirSync(dirTarget);

    assert.throws(() => storage.writeJsonAtomic(dirTarget, { ok: true }));
    assert.throws(() => storage.writeJsonAtomic(path.join(tmpDir, "u.json"), undefined), TypeError);

    const leftoverTmp = fs.readdirSync(tmpDir).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftoverTmp, []);
  });

  it("writeJsonQueued serializes concurrent writes cleanly and flushWriteQueues drains them", async () => {
    const target = path.join(tmpDir, "queued.json");
    const writes = Array.from({ length: 20 }, (_, i) => storage.writeJsonQueued(target, { i }));
    await Promise.all(writes);
    await storage.flushWriteQueues();

    assert.deepEqual(storage.readJson(target, null), { i: 19 });
    const leftoverTmp = fs.readdirSync(tmpDir).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftoverTmp, []);
  });

  it("acquireInstanceLock blocks live PID, cleans stale PID, and releaseInstanceLock checks ownership", async () => {
    const lockPath = path.join(tmpDir, ".argus.lock");

    // Stale dead PID lockfile should be replaced cleanly
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 9999999, port: 4545 }), "utf8");
    const acquiredAfterStale = storage.acquireInstanceLock(lockPath, 4545);
    assert.equal(acquiredAfterStale.acquired, true);
    assert.equal(acquiredAfterStale.pid, process.pid);

    // Releasing removes own lock
    storage.releaseInstanceLock(lockPath);
    assert.equal(fs.existsSync(lockPath), false);

    // Spawn a real live child process to hold the lock
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const s = require(${JSON.stringify(path.resolve(__dirname, "../../src/core/storage.js"))});
         const r = s.acquireInstanceLock(${JSON.stringify(lockPath)}, 4545);
         process.stdout.write(JSON.stringify(r) + "\\n");
         setTimeout(() => { s.releaseInstanceLock(${JSON.stringify(lockPath)}); process.exit(0); }, 4000);`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );

    try {
      const childLockMsg = await new Promise((resolve, reject) => {
        let buf = "";
        child.stdout.on("data", (d) => {
          buf += d.toString("utf8");
          if (buf.includes("\n")) resolve(JSON.parse(buf.trim()));
        });
        child.on("error", reject);
        child.on("exit", (code) => {
          if (!buf.includes("\n")) reject(new Error(`Child exited early with ${code}`));
        });
      });

      assert.equal(childLockMsg.acquired, true);
      assert.equal(childLockMsg.pid, child.pid);

      const secondAttempt = storage.acquireInstanceLock(lockPath, 4545);
      assert.equal(secondAttempt.acquired, false);
      assert.equal(secondAttempt.reason, "already_running");
      assert.equal(secondAttempt.existingPid, child.pid);

      // releaseInstanceLock must NOT remove another PID's lockfile
      storage.releaseInstanceLock(lockPath);
      assert.equal(fs.existsSync(lockPath), true);
    } finally {
      child.kill();
      await new Promise((r) => child.once("exit", r));
    }
  });
});
