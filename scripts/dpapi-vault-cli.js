#!/usr/bin/env node
"use strict";

/**
 * TEPEGÖZ DPAPI Vault CLI — Zero-dependency secret sealing & status auditor.
 *
 * Usage:
 *   node scripts/dpapi-vault-cli.js status [--data-dir <dir>] [--json]
 *   node scripts/dpapi-vault-cli.js seal   [--data-dir <dir>] [--json]
 *
 * Inspects or seals secret fields in ai-config.json and security.json using
 * src/core/dpapi-vault.js (dpapi:v1:...) and atomic JSON writes via
 * src/core/storage.js. Never prints any secret plaintext or ciphertext value.
 */

const fs = require("fs");
const path = require("path");

const {
  DPAPI_PREFIX,
  SECRET_CONFIG_FIELDS,
  isDpapiAvailable,
  sealConfigSecrets,
} = require("../src/core/dpapi-vault");
const defaultStorage = require("../src/core/storage");

const TARGET_SPECS = Object.freeze([
  {
    file: "ai-config.json",
    fields: Object.freeze(SECRET_CONFIG_FIELDS.filter((field) => field !== "tokenSecret")),
  },
  {
    file: "security.json",
    fields: Object.freeze(["tokenSecret"]),
  },
]);

function classifyFieldValue(value) {
  if (typeof value !== "string" || !value.trim()) {
    return "unset";
  }
  const trimmed = value.trim();
  if (trimmed.startsWith(DPAPI_PREFIX)) {
    const payload = trimmed.slice(DPAPI_PREFIX.length).trim();
    if (payload.length > 0 && /^[A-Za-z0-9+/=]+$/.test(payload)) {
      return "sealed";
    }
  }
  return "plaintext";
}

function readJsonStrict(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, data: null, error: null };
  }
  try {
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      return { exists: true, data: null, error: "not_a_file" };
    }
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { exists: true, data: null, error: "invalid_json_object" };
    }
    return { exists: true, data: parsed, error: null };
  } catch {
    // Never include parse error messages because they can echo surrounding secret tokens.
    return { exists: true, data: null, error: "invalid_json" };
  }
}

function inspectFields(data, fields) {
  const states = {};
  const counts = { sealed: 0, plaintext: 0, unset: 0 };
  for (const field of fields) {
    const state = data ? classifyFieldValue(data[field]) : "unset";
    states[field] = state;
    counts[state] += 1;
  }
  return { states, counts };
}

function resolveDataDir(dataDir) {
  if (typeof dataDir === "string" && dataDir.trim()) {
    return path.resolve(dataDir.trim());
  }
  if (typeof process.env.ARGUS_DATA_DIR === "string" && process.env.ARGUS_DATA_DIR.trim()) {
    return path.resolve(process.env.ARGUS_DATA_DIR.trim());
  }
  return path.resolve(__dirname, "..");
}

function getVaultStatus({ dataDir } = {}) {
  const resolvedDir = resolveDataDir(dataDir);
  const files = [];
  let sealedCount = 0;
  let plaintextCount = 0;
  let unsetCount = 0;
  let hasErrors = false;

  for (const spec of TARGET_SPECS) {
    const targetPath = path.join(resolvedDir, spec.file);
    const readRes = readJsonStrict(targetPath);
    const { states, counts } = inspectFields(readRes.data, spec.fields);
    if (readRes.error) hasErrors = true;
    sealedCount += counts.sealed;
    plaintextCount += counts.plaintext;
    unsetCount += counts.unset;
    files.push({
      file: spec.file,
      exists: readRes.exists,
      error: readRes.error,
      fields: states,
      counts,
    });
  }

  return {
    ok: !hasErrors,
    command: "status",
    dataDir: resolvedDir,
    dpapiAvailable: isDpapiAvailable(),
    files,
    summary: {
      sealedCount,
      plaintextCount,
      unsetCount,
    },
  };
}

function removePlaintextBackupQuietly(filePath) {
  const bakPath = `${path.resolve(filePath)}.bak`;
  try {
    if (fs.existsSync(bakPath)) {
      fs.unlinkSync(bakPath);
    }
  } catch {
    // Best-effort cleanup so prior plaintext backups are not retained on disk.
  }
}

function sealVault({ dataDir, runner, storage = defaultStorage } = {}) {
  const resolvedDir = resolveDataDir(dataDir);
  const customRunner = typeof runner === "function" ? runner : null;
  const dpapiReady = customRunner ? true : isDpapiAvailable();
  const files = [];
  let sealedCount = 0;
  let newlySealedCount = 0;
  let plaintextCount = 0;
  let unsetCount = 0;
  let failedCount = 0;
  let hasErrors = false;

  for (const spec of TARGET_SPECS) {
    const targetPath = path.join(resolvedDir, spec.file);
    const readRes = readJsonStrict(targetPath);
    if (readRes.error) {
      hasErrors = true;
      const { states, counts } = inspectFields(null, spec.fields);
      unsetCount += counts.unset;
      files.push({
        file: spec.file,
        exists: readRes.exists,
        changed: false,
        error: readRes.error,
        sealedFields: [],
        failedFields: [],
        fields: states,
        counts,
      });
      continue;
    }

    if (!readRes.exists || !readRes.data) {
      const { states, counts } = inspectFields(null, spec.fields);
      unsetCount += counts.unset;
      files.push({
        file: spec.file,
        exists: false,
        changed: false,
        error: null,
        sealedFields: [],
        failedFields: [],
        fields: states,
        counts,
      });
      continue;
    }

    const before = inspectFields(readRes.data, spec.fields);
    const plaintextFields = spec.fields.filter((f) => before.states[f] === "plaintext");

    if (plaintextFields.length === 0) {
      sealedCount += before.counts.sealed;
      plaintextCount += before.counts.plaintext;
      unsetCount += before.counts.unset;
      files.push({
        file: spec.file,
        exists: true,
        changed: false,
        error: null,
        sealedFields: [],
        failedFields: [],
        fields: before.states,
        counts: before.counts,
      });
      continue;
    }

    const candidate = customRunner
      ? sealConfigSecrets(readRes.data, plaintextFields, customRunner)
      : sealConfigSecrets(readRes.data, plaintextFields);
    const after = inspectFields(candidate, spec.fields);

    const sealedFields = plaintextFields.filter((f) => after.states[f] === "sealed");
    const failedFields = plaintextFields.filter((f) => after.states[f] !== "sealed");

    let changed = false;
    let writeError = null;
    if (sealedFields.length > 0) {
      try {
        storage.writeJsonAtomic(targetPath, candidate);
        removePlaintextBackupQuietly(targetPath);
        changed = true;
      } catch {
        writeError = "atomic_write_failed";
        hasErrors = true;
      }
    }

    const finalStates = changed ? after.states : before.states;
    const finalCounts = changed ? after.counts : before.counts;
    const effectiveSealed = changed ? sealedFields : [];
    const effectiveFailed = writeError ? plaintextFields : failedFields;

    sealedCount += finalCounts.sealed;
    plaintextCount += finalCounts.plaintext;
    unsetCount += finalCounts.unset;
    newlySealedCount += effectiveSealed.length;
    failedCount += effectiveFailed.length;

    files.push({
      file: spec.file,
      exists: true,
      changed,
      error: writeError || (effectiveFailed.length > 0 && !dpapiReady ? "dpapi_unavailable" : null),
      sealedFields: effectiveSealed,
      failedFields: effectiveFailed,
      fields: finalStates,
      counts: finalCounts,
    });
  }

  return {
    ok: !hasErrors && failedCount === 0,
    command: "seal",
    dataDir: resolvedDir,
    dpapiAvailable: dpapiReady,
    files,
    summary: {
      sealedCount,
      newlySealedCount,
      plaintextCount,
      unsetCount,
      failedCount,
    },
  };
}

function formatReport(report) {
  const lines = [];
  lines.push(`TEPEGÖZ DPAPI Vault (${report.command})`);
  lines.push(`DPAPI available: ${report.dpapiAvailable ? "yes" : "no"}`);
  for (const entry of report.files) {
    const meta = entry.exists
      ? entry.error
        ? `ERROR: ${entry.error}`
        : `sealed=${entry.counts.sealed} plaintext=${entry.counts.plaintext} unset=${entry.counts.unset}`
      : "missing";
    const sealNote =
      report.command === "seal" && Array.isArray(entry.sealedFields) && entry.sealedFields.length > 0
        ? ` [newly sealed: ${entry.sealedFields.join(", ")}]`
        : "";
    lines.push(`- ${entry.file}: ${meta}${sealNote}`);
    if (entry.exists && !entry.error) {
      for (const [field, state] of Object.entries(entry.fields)) {
        lines.push(`    ${field}: ${state}`);
      }
    }
    if (Array.isArray(entry.failedFields) && entry.failedFields.length > 0) {
      lines.push(`    failed_to_seal: ${entry.failedFields.join(", ")}`);
    }
  }
  const s = report.summary;
  if (report.command === "seal") {
    lines.push(
      `Summary: newly_sealed=${s.newlySealedCount} sealed=${s.sealedCount} plaintext=${s.plaintextCount} unset=${s.unsetCount} failed=${s.failedCount}`
    );
  } else {
    lines.push(
      `Summary: sealed=${s.sealedCount} plaintext=${s.plaintextCount} unset=${s.unsetCount}`
    );
  }
  return `${lines.join("\n")}\n`;
}

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  let command = "";
  let dataDir = null;
  let json = false;
  let help = false;
  let error = null;

  for (let i = 0; i < args.length; i++) {
    const token = String(args[i] || "");
    if (token === "-h" || token === "--help") {
      help = true;
    } else if (token === "--json") {
      json = true;
    } else if (token === "--data-dir") {
      const next = i + 1 < args.length ? String(args[i + 1] || "") : "";
      if (!next || next.startsWith("-")) {
        error = "Missing value for --data-dir";
      } else {
        dataDir = next;
        i += 1;
      }
    } else if (token.startsWith("--data-dir=")) {
      const val = token.slice("--data-dir=".length);
      if (!val.trim()) {
        error = "Missing value for --data-dir";
      } else {
        dataDir = val;
      }
    } else if (!token.startsWith("-") && !command) {
      command = token.toLowerCase();
    }
  }

  return { command, dataDir, json, help, error };
}

function usageText() {
  return [
    "Usage:",
    "  node scripts/dpapi-vault-cli.js status [--data-dir <dir>] [--json]",
    "  node scripts/dpapi-vault-cli.js seal   [--data-dir <dir>] [--json]",
    "",
  ].join("\n");
}

function runCli(argv, options = {}) {
  const parsed = parseArgs(argv);
  const writeOut =
    typeof options.stdout === "function" ? options.stdout : (text) => process.stdout.write(text);
  const writeErr =
    typeof options.stderr === "function" ? options.stderr : (text) => process.stderr.write(text);

  if (parsed.error) {
    const errText = `${parsed.error}\n${usageText()}`;
    writeErr(errText);
    return { exitCode: 1, report: null, output: errText };
  }

  if (parsed.help || !parsed.command) {
    const text = usageText();
    if (parsed.help) {
      writeOut(text);
      return { exitCode: 0, report: null, output: text };
    }
    writeErr(text);
    return { exitCode: 1, report: null, output: text };
  }

  const effectiveDataDir = parsed.dataDir !== null ? parsed.dataDir : options.dataDir;

  if (parsed.command === "status") {
    const report = getVaultStatus({ dataDir: effectiveDataDir });
    const output = parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report);
    writeOut(output);
    return { exitCode: report.ok ? 0 : 1, report, output };
  }

  if (parsed.command === "seal") {
    const report = sealVault({
      dataDir: effectiveDataDir,
      runner: options.runner,
      storage: options.storage || defaultStorage,
    });
    const output = parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report);
    writeOut(output);
    return { exitCode: report.ok ? 0 : 1, report, output };
  }

  const errText = `Unknown command: ${parsed.command}\n${usageText()}`;
  writeErr(errText);
  return { exitCode: 1, report: null, output: errText };
}

if (require.main === module) {
  const res = runCli(process.argv.slice(2));
  process.exitCode = res.exitCode;
}

module.exports = {
  TARGET_SPECS,
  classifyFieldValue,
  getVaultStatus,
  sealVault,
  formatReport,
  runCli,
};
