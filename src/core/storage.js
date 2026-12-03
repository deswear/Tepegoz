const fs = require("fs");
const path = require("path");

const stats = {
  totalReads: 0,
  totalWrites: 0,
  totalRecoveries: 0,
  totalQuarantines: 0,
  totalErrors: 0,
  lastWriteIso: null,
};

let writeSeq = 0;
const writeQueues = new Map();
const heldLocks = new Set();

function resolveFallback(fallbackValue) {
  return typeof fallbackValue === "function" ? fallbackValue() : fallbackValue;
}

function quarantineFile(filePath, ts) {
  let corruptPath = `${filePath}.corrupt.${ts}`;
  if (fs.existsSync(corruptPath)) {
    corruptPath = `${filePath}.corrupt.${ts}.${++writeSeq}`;
  }
  try {
    fs.renameSync(filePath, corruptPath);
  } catch {
    fs.copyFileSync(filePath, corruptPath);
    fs.unlinkSync(filePath);
  }
  stats.totalQuarantines++;
  console.error(`[TEPEGÖZ Storage] Corrupt JSON quarantined: ${filePath} -> ${corruptPath}`);
  return corruptPath;
}

function readJson(filePath, fallbackValue) {
  stats.totalReads++;
  const target = path.resolve(filePath);
  if (!fs.existsSync(target)) {
    return resolveFallback(fallbackValue);
  }

  try {
    if (fs.statSync(target).isDirectory()) {
      stats.totalErrors++;
      console.error(`[TEPEGÖZ Storage] Target is a directory, not a JSON file: ${target}`);
      return resolveFallback(fallbackValue);
    }
  } catch (statErr) {
    if (statErr && statErr.code === "ENOENT") {
      return resolveFallback(fallbackValue);
    }
    stats.totalErrors++;
    console.error(`[TEPEGÖZ Storage] Failed to stat ${target}:`, statErr.message);
    return resolveFallback(fallbackValue);
  }

  try {
    const raw = fs.readFileSync(target, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch {
    const ts = Date.now();
    try {
      quarantineFile(target, ts);
    } catch (qErr) {
      stats.totalErrors++;
      console.error(`[TEPEGÖZ Storage] Failed to quarantine ${target}:`, qErr.message);
    }

    const bakPath = `${target}.bak`;
    if (fs.existsSync(bakPath)) {
      try {
        const bakRaw = fs.readFileSync(bakPath, "utf8").replace(/^\uFEFF/, "");
        const recovered = JSON.parse(bakRaw);
        const restoreTmp = `${target}.${process.pid}.${++writeSeq}.tmp`;
        try {
          fs.copyFileSync(bakPath, restoreTmp);
          fs.renameSync(restoreTmp, target);
        } catch (restoreErr) {
          try {
            if (fs.existsSync(restoreTmp)) fs.unlinkSync(restoreTmp);
          } catch {
            // ignore
          }
          console.warn(`[TEPEGÖZ Storage] Recovered in-memory from ${bakPath}, disk restore failed: ${restoreErr.message}`);
        }
        stats.totalRecoveries++;
        console.warn(`[TEPEGÖZ Storage] Recovered ${target} from ${bakPath}`);
        return recovered;
      } catch {
        try {
          quarantineFile(bakPath, ts);
        } catch {
          // ignore
        }
      }
    }

    return resolveFallback(fallbackValue);
  }
}

function unlinkQuietly(p) {
  try {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch {
    // ignore
  }
}

function writeJsonAtomic(filePath, data) {
  const content = JSON.stringify(data, null, 2);
  if (typeof content !== "string") {
    throw new TypeError("writeJsonAtomic: data is not JSON-serializable");
  }

  const target = path.resolve(filePath);
  const seq = ++writeSeq;
  const tmpPath = `${target}.${process.pid}.${seq}.tmp`;
  const bakPath = `${target}.bak`;
  const bakTmpPath = `${bakPath}.${process.pid}.${seq}.tmp`;

  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(tmpPath, content, "utf8");

    if (fs.existsSync(target)) {
      const targetStat = fs.statSync(target);
      if (targetStat.isDirectory()) {
        const dirErr = new Error(`EISDIR: illegal operation on a directory, open '${target}'`);
        dirErr.code = "EISDIR";
        throw dirErr;
      }
      fs.copyFileSync(target, bakTmpPath);
      fs.renameSync(bakTmpPath, bakPath);
    }

    fs.renameSync(tmpPath, target);
    stats.totalWrites++;
    stats.lastWriteIso = new Date().toISOString();
    return true;
  } catch (err) {
    unlinkQuietly(tmpPath);
    unlinkQuietly(bakTmpPath);
    stats.totalErrors++;
    throw err;
  }
}

function writeJsonQueued(filePath, data) {
  const target = path.resolve(filePath);
  const prev = writeQueues.get(target) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => writeJsonAtomic(target, data));

  const tracked = next.then(
    () => {
      if (writeQueues.get(target) === tracked) {
        writeQueues.delete(target);
      }
    },
    () => {
      if (writeQueues.get(target) === tracked) {
        writeQueues.delete(target);
      }
    }
  );

  writeQueues.set(target, tracked);
  return next;
}

async function flushWriteQueues() {
  while (writeQueues.size > 0) {
    const pending = Array.from(writeQueues.values());
    await Promise.allSettled(pending);
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function writeLockPayloadAtomic(targetLock, payload) {
  const tmpLock = `${targetLock}.${process.pid}.${++writeSeq}.tmp`;
  try {
    fs.writeFileSync(tmpLock, payload, "utf8");
    fs.renameSync(tmpLock, targetLock);
  } catch (err) {
    unlinkQuietly(tmpLock);
    throw err;
  }
}

function updateInstanceLockPort(lockPath, port) {
  const targetLock = path.resolve(lockPath);
  if (!heldLocks.has(targetLock)) return false;
  const payload = JSON.stringify(
    {
      pid: process.pid,
      port: port ?? null,
      startedAt: new Date().toISOString(),
      cwd: process.cwd(),
    },
    null,
    2
  );
  try {
    writeLockPayloadAtomic(targetLock, payload);
    return true;
  } catch {
    return false;
  }
}

const REAP_STALE_MS = 10000;
const SLEEP_SAB =
  typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;

function syncSleepMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  if (SLEEP_SAB) {
    try {
      Atomics.wait(SLEEP_SAB, 0, 0, ms);
      return;
    } catch {
      // fallback below
    }
  }
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // brief synchronous backoff
  }
}

function acquireInstanceLock(lockPath, port) {
  const targetLock = path.resolve(lockPath);
  const reapLock = `${targetLock}.reap`;
  const payload = JSON.stringify(
    {
      pid: process.pid,
      port: port ?? null,
      startedAt: new Date().toISOString(),
      cwd: process.cwd(),
    },
    null,
    2
  );

  fs.mkdirSync(path.dirname(targetLock), { recursive: true });

  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      fs.writeFileSync(targetLock, payload, { encoding: "utf8", flag: "wx" });
      heldLocks.add(targetLock);
      return {
        acquired: true,
        pid: process.pid,
        port: port ?? null,
        lockPath: targetLock,
      };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let existing = null;
      try {
        existing = JSON.parse(fs.readFileSync(targetLock, "utf8"));
      } catch {
        existing = null;
      }

      if (existing && isPidAlive(existing.pid)) {
        return {
          acquired: false,
          reason: "already_running",
          existingPid: existing.pid,
          existingPort: existing.port ?? null,
          lockPath: targetLock,
        };
      }

      try {
        fs.writeFileSync(
          reapLock,
          JSON.stringify({ pid: process.pid, ts: Date.now() }),
          { encoding: "utf8", flag: "wx" }
        );
      } catch (reapErr) {
        if (reapErr && reapErr.code === "EEXIST") {
          let reapInfo = null;
          try {
            reapInfo = JSON.parse(fs.readFileSync(reapLock, "utf8"));
          } catch {
            reapInfo = null;
          }
          let reapStale = false;
          if (reapInfo && Number.isInteger(reapInfo.pid)) {
            const expired = Number.isFinite(reapInfo.ts) && Date.now() - reapInfo.ts > REAP_STALE_MS;
            if (!isPidAlive(reapInfo.pid) || expired) {
              reapStale = true;
            }
          } else {
            try {
              const st = fs.statSync(reapLock);
              if (Date.now() - st.mtimeMs > REAP_STALE_MS) {
                reapStale = true;
              }
            } catch {
              // ENOENT: reap lock already released
            }
          }
          if (reapStale) {
            unlinkQuietly(reapLock);
          } else {
            syncSleepMs(5 + Math.floor(Math.random() * 15));
          }
        } else {
          syncSleepMs(5 + Math.floor(Math.random() * 10));
        }
        continue;
      }

      try {
        let current = null;
        let lockExists = true;
        try {
          current = JSON.parse(fs.readFileSync(targetLock, "utf8"));
        } catch (readErr) {
          if (readErr && readErr.code === "ENOENT") {
            lockExists = false;
          } else {
            syncSleepMs(10);
            try {
              current = JSON.parse(fs.readFileSync(targetLock, "utf8"));
            } catch (retryErr) {
              if (retryErr && retryErr.code === "ENOENT") {
                lockExists = false;
              } else {
                current = null;
              }
            }
          }
        }

        if (lockExists) {
          if (current && isPidAlive(current.pid)) {
            return {
              acquired: false,
              reason: "already_running",
              existingPid: current.pid,
              existingPort: current.port ?? null,
              lockPath: targetLock,
            };
          }
          unlinkQuietly(targetLock);
        }
      } finally {
        unlinkQuietly(reapLock);
      }
    }
  }

  let existing = null;
  try {
    existing = JSON.parse(fs.readFileSync(targetLock, "utf8"));
  } catch {
    existing = null;
  }
  return {
    acquired: false,
    reason: "already_running",
    existingPid: existing ? existing.pid : null,
    existingPort: existing ? existing.port ?? null : null,
    lockPath: targetLock,
  };
}

function releaseInstanceLock(lockPath) {
  if (!lockPath) {
    for (const held of Array.from(heldLocks)) {
      releaseInstanceLock(held);
    }
    return;
  }

  const targetLock = path.resolve(lockPath);
  heldLocks.delete(targetLock);
  try {
    if (fs.existsSync(targetLock)) {
      const existing = JSON.parse(fs.readFileSync(targetLock, "utf8"));
      if (existing && existing.pid === process.pid) {
        fs.unlinkSync(targetLock);
      }
    }
  } catch {
    // ignore ENOENT / parse errors during teardown
  }
}

function getStorageStats() {
  return {
    ...stats,
    pendingQueues: writeQueues.size,
    heldLocks: heldLocks.size,
  };
}

module.exports = {
  readJson,
  writeJsonAtomic,
  writeJsonQueued,
  flushWriteQueues,
  flushWrites: flushWriteQueues,
  acquireInstanceLock,
  updateInstanceLockPort,
  releaseInstanceLock,
  getStorageStats,
  isPidAlive,
};
