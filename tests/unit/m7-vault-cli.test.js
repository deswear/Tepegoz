"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dpapiVault = require("../../src/core/dpapi-vault");
const vaultCli = require("../../scripts/dpapi-vault-cli");

function makeFakeDpapiRunner() {
  return (action, b64) => {
    if (action === "protect") {
      return Buffer.from(`MOCKDPAPI:${b64}`, "utf8").toString("base64");
    }
    if (action === "unprotect") {
      const decoded = Buffer.from(b64, "base64").toString("utf8");
      if (!decoded.startsWith("MOCKDPAPI:")) {
        throw new Error("corrupt mock blob");
      }
      return decoded.slice("MOCKDPAPI:".length);
    }
    throw new Error(`unexpected action: ${action}`);
  };
}

describe("M7 — DPAPI Vault CLI", () => {
  it("dpapi-vault-cli status and seal audit & seal ai-config.json and security.json atomically with zero secret leaks", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-vault-cli-"));
    const fakeRunner = makeFakeDpapiRunner();
    const secrets = {
      geminiApiKey: "AIzaSy-ALREADY-SEALED-SECRET-001",
      grokApiKey: "xai-PLAIN-GROK-SECRET-002",
      linkedinAccessToken: "LI-PLAIN-TOKEN-003",
      telegramBotToken: "TG-PLAIN-TOKEN-004",
      tokenSecret: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
    };

    try {
      const preSealedGemini = dpapiVault.sealSecret(secrets.geminiApiKey, fakeRunner);
      const aiConfigPath = path.join(tmpDir, "ai-config.json");
      const securityPath = path.join(tmpDir, "security.json");

      fs.writeFileSync(
        aiConfigPath,
        JSON.stringify(
          {
            provider: "grok",
            geminiModel: "gemini-2.5-flash",
            geminiApiKey: preSealedGemini,
            grokApiKey: secrets.grokApiKey,
            groqApiKey: "",
            linkedinAccessToken: secrets.linkedinAccessToken,
            telegramBotToken: secrets.telegramBotToken,
          },
          null,
          2
        ),
        "utf8"
      );
      fs.writeFileSync(
        securityPath,
        JSON.stringify(
          {
            lanLockEnabled: true,
            pinHash: "deadbeef",
            pinSalt: "cafebabe",
            requireLocalhostAuth: false,
            tokenSecret: secrets.tokenSecret,
          },
          null,
          2
        ),
        "utf8"
      );

      // 1. status (text + --json) reports sealed/plaintext/unset accurately and NEVER leaks any secret
      let statusTextOut = "";
      const statusText = vaultCli.runCli(["status", "--data-dir", tmpDir], {
        stdout: (s) => {
          statusTextOut += s;
        },
        stderr: () => {},
      });
      assert.equal(statusText.exitCode, 0);
      assert.equal(statusText.report.ok, true);
      assert.equal(statusText.report.summary.sealedCount, 1);
      assert.equal(statusText.report.summary.plaintextCount, 4);
      assert.equal(statusText.report.summary.unsetCount, 1);

      let statusJsonOut = "";
      const statusJson = vaultCli.runCli(["status", "--data-dir", tmpDir, "--json"], {
        stdout: (s) => {
          statusJsonOut += s;
        },
        stderr: () => {},
      });
      assert.equal(statusJson.exitCode, 0);
      const parsedStatus = JSON.parse(statusJsonOut);
      const aiStatus = parsedStatus.files.find((f) => f.file === "ai-config.json");
      const secStatus = parsedStatus.files.find((f) => f.file === "security.json");
      assert.equal(aiStatus.fields.geminiApiKey, "sealed");
      assert.equal(aiStatus.fields.grokApiKey, "plaintext");
      assert.equal(aiStatus.fields.groqApiKey, "unset");
      assert.equal(aiStatus.fields.linkedinAccessToken, "plaintext");
      assert.equal(aiStatus.fields.telegramBotToken, "plaintext");
      assert.equal(secStatus.fields.tokenSecret, "plaintext");

      for (const secretVal of [...Object.values(secrets), preSealedGemini]) {
        assert.ok(!statusTextOut.includes(secretVal), "status text output leaked secret");
        assert.ok(!statusJsonOut.includes(secretVal), "status JSON output leaked secret");
      }

      // 2. seal with mocked DPAPI runner seals all 4 plaintext secrets atomically
      let sealOut = "";
      const sealRes = vaultCli.runCli(["seal", "--data-dir", tmpDir], {
        runner: fakeRunner,
        stdout: (s) => {
          sealOut += s;
        },
        stderr: () => {},
      });
      assert.equal(sealRes.exitCode, 0);
      assert.equal(sealRes.report.ok, true);
      assert.equal(sealRes.report.summary.newlySealedCount, 4);
      assert.equal(sealRes.report.summary.sealedCount, 5);
      assert.equal(sealRes.report.summary.plaintextCount, 0);
      assert.equal(sealRes.report.summary.failedCount, 0);

      for (const secretVal of [...Object.values(secrets), preSealedGemini]) {
        assert.ok(!sealOut.includes(secretVal), "seal CLI output leaked secret");
        assert.ok(!JSON.stringify(sealRes.report).includes(secretVal), "seal report leaked secret");
      }

      // 3. Verify ZERO plaintext secret leaks anywhere on disk (including no leftover plaintext .bak files!)
      const diskFiles = fs.readdirSync(tmpDir);
      assert.deepEqual(diskFiles.sort(), ["ai-config.json", "security.json"]);
      for (const filename of diskFiles) {
        const raw = fs.readFileSync(path.join(tmpDir, filename), "utf8");
        for (const secretVal of Object.values(secrets)) {
          assert.ok(!raw.includes(secretVal), `plaintext secret leaked on disk in ${filename}`);
        }
      }

      // 4. Verify disk JSON is sealed with dpapi:v1:..., preserves non-secrets, and round-trips via unseal
      const sealedAiDisk = JSON.parse(fs.readFileSync(aiConfigPath, "utf8"));
      const sealedSecDisk = JSON.parse(fs.readFileSync(securityPath, "utf8"));
      assert.equal(sealedAiDisk.provider, "grok");
      assert.equal(sealedAiDisk.geminiModel, "gemini-2.5-flash");
      assert.equal(sealedAiDisk.geminiApiKey, preSealedGemini, "already-sealed field must not be double-sealed");
      assert.ok(sealedAiDisk.grokApiKey.startsWith(dpapiVault.DPAPI_PREFIX));
      assert.ok(sealedAiDisk.linkedinAccessToken.startsWith(dpapiVault.DPAPI_PREFIX));
      assert.ok(sealedAiDisk.telegramBotToken.startsWith(dpapiVault.DPAPI_PREFIX));
      assert.equal(sealedAiDisk.groqApiKey, "");

      assert.equal(sealedSecDisk.lanLockEnabled, true);
      assert.equal(sealedSecDisk.pinHash, "deadbeef");
      assert.equal(sealedSecDisk.pinSalt, "cafebabe");
      assert.ok(sealedSecDisk.tokenSecret.startsWith(dpapiVault.DPAPI_PREFIX));

      const unsealedAi = dpapiVault.unsealConfigSecrets(
        sealedAiDisk,
        dpapiVault.SECRET_CONFIG_FIELDS,
        fakeRunner
      );
      assert.equal(unsealedAi.geminiApiKey, secrets.geminiApiKey);
      assert.equal(unsealedAi.grokApiKey, secrets.grokApiKey);
      assert.equal(unsealedAi.linkedinAccessToken, secrets.linkedinAccessToken);
      assert.equal(unsealedAi.telegramBotToken, secrets.telegramBotToken);
      assert.equal(dpapiVault.unsealSecret(sealedSecDisk.tokenSecret, fakeRunner), secrets.tokenSecret);

      // 5. Idempotency: second seal run makes zero changes
      const secondSeal = vaultCli.sealVault({ dataDir: tmpDir, runner: fakeRunner });
      assert.equal(secondSeal.ok, true);
      assert.equal(secondSeal.summary.newlySealedCount, 0);
      assert.equal(secondSeal.summary.sealedCount, 5);
      assert.equal(secondSeal.summary.plaintextCount, 0);
      assert.equal(secondSeal.files.every((f) => f.changed === false), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("dpapi-vault-cli handles missing files, invalid JSON without leaking contents, and failing DPAPI runner", () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-vault-empty-"));
    const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-vault-corrupt-"));
    const failDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-vault-fail-"));
    try {
      // Missing files: succeeds cleanly without creating files
      const emptyStatus = vaultCli.getVaultStatus({ dataDir: emptyDir });
      assert.equal(emptyStatus.ok, true);
      assert.equal(emptyStatus.summary.sealedCount, 0);
      assert.equal(emptyStatus.summary.plaintextCount, 0);
      assert.equal(emptyStatus.files.every((f) => f.exists === false), true);

      const emptySeal = vaultCli.sealVault({ dataDir: emptyDir, runner: makeFakeDpapiRunner() });
      assert.equal(emptySeal.ok, true);
      assert.deepEqual(fs.readdirSync(emptyDir), []);

      // Corrupt JSON: returns error and NEVER echoes raw secret bytes from invalid file
      const leakGuard = "CORRUPT_SECRET_SHOULD_NEVER_PRINT_999";
      fs.writeFileSync(
        path.join(corruptDir, "ai-config.json"),
        `{"grokApiKey": "${leakGuard}`,
        "utf8"
      );
      let corruptOut = "";
      const corruptRes = vaultCli.runCli(["status", "--data-dir", corruptDir], {
        stdout: (s) => {
          corruptOut += s;
        },
        stderr: (s) => {
          corruptOut += s;
        },
      });
      assert.equal(corruptRes.exitCode, 1);
      assert.equal(corruptRes.report.ok, false);
      assert.equal(
        corruptRes.report.files.find((f) => f.file === "ai-config.json").error,
        "invalid_json"
      );
      assert.ok(!corruptOut.includes(leakGuard), "invalid JSON error must not echo file contents");

      // Failing DPAPI runner: reports failure, leaves file unchanged, zero secret leak
      const failSecret = "FAIL_RUNNER_SECRET_888";
      const failSecPath = path.join(failDir, "security.json");
      const originalRaw = JSON.stringify({ lanLockEnabled: true, tokenSecret: failSecret });
      fs.writeFileSync(failSecPath, originalRaw, "utf8");
      let failOut = "";
      const failRes = vaultCli.runCli(["seal", "--data-dir", failDir], {
        runner: () => {
          throw new Error("dpapi failure");
        },
        stdout: (s) => {
          failOut += s;
        },
        stderr: (s) => {
          failOut += s;
        },
      });
      assert.equal(failRes.exitCode, 1);
      assert.equal(failRes.report.ok, false);
      assert.equal(failRes.report.summary.failedCount, 1);
      assert.equal(fs.readFileSync(failSecPath, "utf8"), originalRaw);
      assert.ok(!failOut.includes(failSecret), "failed seal output must not leak secret");
    } finally {
      for (const d of [emptyDir, corruptDir, failDir]) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });
});
