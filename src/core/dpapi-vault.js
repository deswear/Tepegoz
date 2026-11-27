"use strict";

const { execFileSync } = require("child_process");

const DPAPI_PREFIX = "dpapi:v1:";
const SECRET_CONFIG_FIELDS = Object.freeze([
  "geminiApiKey",
  "grokApiKey",
  "groqApiKey",
  "binanceApiKey",
  "binanceApiSecret",
  "tokenSecret",
  "telegramBotToken",
  "linkedinAccessToken",
]);

function isTestMode() {
  return process.env.NODE_ENV === "test" || process.env.ARGUS_TEST_MODE === "1";
}

function isDpapiAvailable() {
  return process.platform === "win32" && !isTestMode();
}

function runPowerShellDpapi(action, b64Input) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$raw = [Convert]::FromBase64String($env:ARGUS_DPAPI_B64)",
    action === "protect"
      ? "$out = [System.Security.Cryptography.ProtectedData]::Protect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)"
      : "$out = [System.Security.Cryptography.ProtectedData]::Unprotect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Convert]::ToBase64String($out))",
  ].join("; ");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      env: { ...process.env, ARGUS_DPAPI_B64: String(b64Input || "") },
    }
  ).trim();
}

const defaultSealCache = new Map();
const defaultUnsealCache = new Map();

function sealSecret(plaintext, runner = runPowerShellDpapi) {
  if (typeof plaintext !== "string" || !plaintext) return "";
  if (plaintext.startsWith(DPAPI_PREFIX)) return plaintext;
  if (!isDpapiAvailable() && runner === runPowerShellDpapi) return plaintext;
  if (runner === runPowerShellDpapi && defaultSealCache.has(plaintext)) {
    return defaultSealCache.get(plaintext);
  }
  try {
    const b64In = Buffer.from(plaintext, "utf8").toString("base64");
    const sealedB64 = runner("protect", b64In);
    if (sealedB64) {
      const sealed = `${DPAPI_PREFIX}${sealedB64}`;
      if (runner === runPowerShellDpapi) {
        defaultSealCache.set(plaintext, sealed);
        defaultUnsealCache.set(sealed, plaintext);
      }
      return sealed;
    }
    return plaintext;
  } catch {
    return plaintext;
  }
}

function unsealSecret(stored, runner = runPowerShellDpapi) {
  if (typeof stored !== "string" || !stored) return "";
  if (!stored.startsWith(DPAPI_PREFIX)) return stored;
  if (process.platform !== "win32" && runner === runPowerShellDpapi) return "";
  if (runner === runPowerShellDpapi && defaultUnsealCache.has(stored)) {
    return defaultUnsealCache.get(stored);
  }
  const payload = stored.slice(DPAPI_PREFIX.length).trim();
  if (!/^[A-Za-z0-9+/=]+$/.test(payload)) return "";
  try {
    const b64Out = runner("unprotect", payload);
    const plain = b64Out ? Buffer.from(b64Out, "base64").toString("utf8") : "";
    if (plain && runner === runPowerShellDpapi) {
      defaultUnsealCache.set(stored, plain);
    }
    return plain;
  } catch {
    return "";
  }
}

function sealConfigSecrets(config, fields = SECRET_CONFIG_FIELDS, runner = runPowerShellDpapi) {
  if (!config || typeof config !== "object") return {};
  const out = { ...config };
  for (const key of fields) {
    if (typeof out[key] === "string" && out[key].trim()) {
      out[key] = sealSecret(out[key], runner);
    }
  }
  return out;
}

function unsealConfigSecrets(config, fields = SECRET_CONFIG_FIELDS, runner = runPowerShellDpapi) {
  if (!config || typeof config !== "object") return {};
  const out = { ...config };
  for (const key of fields) {
    if (typeof out[key] === "string" && out[key].startsWith(DPAPI_PREFIX)) {
      out[key] = unsealSecret(out[key], runner);
    }
  }
  return out;
}

module.exports = {
  DPAPI_PREFIX,
  SECRET_CONFIG_FIELDS,
  isDpapiAvailable,
  sealSecret,
  unsealSecret,
  sealConfigSecrets,
  unsealConfigSecrets,
};
