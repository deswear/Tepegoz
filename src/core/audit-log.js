"use strict";

const crypto = require("crypto");

// Tamper-evident action log: each entry carries the hash of the previous one,
// so editing or deleting any past entry breaks every hash after it.
// Arguments are stored only as a hash: the log proves what ran without keeping user text.

const GENESIS_HASH = "0".repeat(64);
const MAX_ENTRIES = 1000;

function sha256(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

function entryPayload(e) {
  return JSON.stringify([e.seq, e.ts, e.tool, e.decision, e.reason, e.argsHash, e.prevHash]);
}

function buildEntry(prev, { tool, decision, reason = "", args = {} }, ts) {
  const entry = {
    seq: prev ? prev.seq + 1 : 1,
    ts: new Date(ts).toISOString(),
    tool: String(tool || "").slice(0, 60),
    decision: String(decision || "").slice(0, 30),
    reason: String(reason || "").slice(0, 80),
    argsHash: sha256(JSON.stringify(args ?? {})),
    prevHash: prev ? prev.hash : GENESIS_HASH,
  };
  entry.hash = sha256(entryPayload(entry));
  return entry;
}

/**
 * Checks every hash and every link. Returns { ok, length, brokenAt } where brokenAt
 * is the seq of the first entry that no longer matches (null when intact).
 * The first stored entry is the anchor: once the log is capped, older entries are gone by design.
 */
function verifyChain(entries) {
  const list = Array.isArray(entries) ? entries : [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    const linked = i === 0 ? true : e.prevHash === list[i - 1].hash && e.seq === list[i - 1].seq + 1;
    if (!linked || sha256(entryPayload(e)) !== e.hash) {
      return { ok: false, length: list.length, brokenAt: e && Number.isFinite(e.seq) ? e.seq : i + 1 };
    }
  }
  return { ok: true, length: list.length, brokenAt: null };
}

function createAuditLog({ filePath = null, storage = null, nowFn = () => Date.now(), maxEntries = MAX_ENTRIES } = {}) {
  let entries = filePath && storage ? storage.readJson(filePath, []) : [];
  if (!Array.isArray(entries)) entries = [];

  function append(evt) {
    const entry = buildEntry(entries[entries.length - 1], evt, nowFn());
    entries.push(entry);
    if (entries.length > maxEntries) entries = entries.slice(-maxEntries);
    if (filePath && storage) storage.writeJsonQueued(filePath, entries).catch(() => {});
    return entry;
  }

  return {
    append,
    list: (limit = 50) => entries.slice(-Math.max(1, Math.min(limit, maxEntries))),
    verify: () => verifyChain(entries),
  };
}

module.exports = { GENESIS_HASH, buildEntry, verifyChain, createAuditLog, sha256 };
