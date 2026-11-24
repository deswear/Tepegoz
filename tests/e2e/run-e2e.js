#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const E2E_DIR = __dirname;
const ROOT_DIR = path.resolve(E2E_DIR, "..", "..");

const TIER_LABELS = {
  1: "Tier 1 — Feature Coverage (Category-Partition)",
  2: "Tier 2 — Boundary & Corner Cases (BVA / Adversarial)",
  3: "Tier 3 — Cross-Feature Pairwise Interactions",
  4: "Tier 4 — Real-World Application Workloads",
};

function printHelp() {
  console.log(`ARGUS v6.1 E2E Progressive Test Runner

Usage:
  node tests/e2e/run-e2e.js [options]

Options:
  --tier=<1|2|3|4>   Run only the specified tier (supports comma-separated, repeated, or "--tier <N>")
  --fail-fast        Stop immediately after the first failing tier
  -h, --help         Show this help message and exit 0

Default (no --tier):
  Runs Tiers 1 -> 2 -> 3 -> 4 sequentially with --test-concurrency=1 and exits 0 iff all selected tests pass.
`);
}

function parseTierTokens(raw, selectedTiers) {
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    return `Invalid tier value "${raw}". Expected 1, 2, 3, or 4.`;
  }
  for (const part of parts) {
    if (!/^[1-4]$/.test(part)) {
      return `Invalid tier value "${part}". Expected 1, 2, 3, or 4.`;
    }
    const num = Number(part);
    if (!selectedTiers.includes(num)) {
      selectedTiers.push(num);
    }
  }
  return null;
}

function parseArgs(argv) {
  const selectedTiers = [];
  let failFast = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--fail-fast") {
      failFast = true;
    } else if (arg.startsWith("--tier=")) {
      const val = arg.slice("--tier=".length).trim();
      const err = parseTierTokens(val, selectedTiers);
      if (err) return { error: err };
    } else if (arg === "--tier") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        return { error: `Invalid or missing value for --tier. Expected 1, 2, 3, or 4.` };
      }
      const err = parseTierTokens(next.trim(), selectedTiers);
      if (err) return { error: err };
      i++;
    } else {
      return { error: `Unknown argument: ${arg}` };
    }
  }

  return {
    help,
    failFast,
    tiers: selectedTiers.length > 0 ? selectedTiers : [1, 2, 3, 4],
  };
}

function discoverTierFiles(tierNum) {
  const prefix = `tier${tierNum}-`;
  const entries = fs.readdirSync(E2E_DIR, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith(".test.js"))
    .map((entry) => path.join(E2E_DIR, entry.name))
    .sort((a, b) => a.localeCompare(b));
}

function runNodeTest(files) {
  return new Promise((resolve) => {
    const startMs = Date.now();
    const child = spawn(process.execPath, ["--test", "--test-concurrency=1", ...files], {
      cwd: ROOT_DIR,
      stdio: "inherit",
      env: { ...process.env },
      shell: false,
    });

    child.on("error", (err) => {
      console.error(`[E2E] Failed to launch node --test: ${err.message}`);
      resolve({ code: 1, durationMs: Date.now() - startMs });
    });

    child.on("close", (code, signal) => {
      const exitCode = signal ? 1 : (code ?? 1);
      resolve({ code: exitCode, durationMs: Date.now() - startMs });
    });
  });
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(`[E2E] Argument error: ${parsed.error}`);
    console.error(`Run "node tests/e2e/run-e2e.js --help" for usage.`);
    process.exit(2);
  }

  if (parsed.help) {
    printHelp();
    process.exit(0);
  }

  const results = [];
  let overallExitCode = 0;

  for (const tierNum of parsed.tiers) {
    const files = discoverTierFiles(tierNum);
    const label = TIER_LABELS[tierNum] || `Tier ${tierNum}`;

    if (files.length === 0) {
      console.error(`\n[E2E] Missing test files for ${label} (expected tests/e2e/tier${tierNum}-*.test.js).`);
      results.push({ tierNum, label, fileCount: 0, passed: false, durationMs: 0, reason: "no test files found" });
      overallExitCode = 1;
      if (parsed.failFast) break;
      continue;
    }

    console.log(`\n============================================================`);
    console.log(`[E2E] Running ${label} (${files.length} file${files.length === 1 ? "" : "s"})`);
    for (const f of files) {
      console.log(`  - ${path.relative(ROOT_DIR, f)}`);
    }
    console.log(`============================================================`);

    const { code, durationMs } = await runNodeTest(files);
    const passed = code === 0;
    results.push({ tierNum, label, fileCount: files.length, passed, durationMs, code });

    if (!passed) {
      overallExitCode = 1;
      if (parsed.failFast) break;
    }
  }

  console.log(`\n==================== E2E SUMMARY ====================`);
  for (const r of results) {
    const status = r.passed ? "PASS" : "FAIL";
    const extra = r.reason ? ` (${r.reason})` : ` (${r.fileCount} files, ${r.durationMs} ms)`;
    console.log(`  [${status}] Tier ${r.tierNum}: ${r.label}${extra}`);
  }
  console.log(`=====================================================`);

  process.exit(overallExitCode);
}

main().catch((err) => {
  console.error(`[E2E] Unexpected runner error: ${err.stack || err.message}`);
  process.exit(1);
});
