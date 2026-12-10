"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createAiBrain } = require("../../src/ai/brain");
const { buildGeminiGenerationConfig } = require("../../src/ai/neon-orchestrator");

function liveContext() {
  return {
    now: "2026-12-10 12:00",
    hostname: "TEPEGOZ",
    ramUsedPct: 40,
    freeGb: 8,
    totalGb: 16,
    activeAlarmsCount: 0,
    alarmsPreview: "Yok",
    downloadsCount: 0,
    downloadsMb: 0,
    pluginsCount: 0,
  };
}

function geminiResponse() {
  const raw = JSON.stringify({ reply: "tamam", actions: [] });
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => raw,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: raw }] } }],
    }),
  };
}

describe("M17: Gemini generationConfig", () => {
  it("keeps temperature for Gemini 3 and omits it for Gemini 4", () => {
    const flash = buildGeminiGenerationConfig({
      model: "gemini-3.8-flash",
      temperature: 0.6,
      jsonMode: true,
    });
    assert.deepEqual(flash, {
      responseMimeType: "application/json",
      temperature: 0.6,
    });

    const neon = buildGeminiGenerationConfig({
      model: "gemini-4-neon",
      temperature: 0.6,
      jsonMode: true,
    });
    assert.equal(Object.hasOwn(neon, "temperature"), false);
    assert.equal(Object.hasOwn(neon, "topP"), false);
    assert.equal(Object.hasOwn(neon, "topK"), false);
    assert.equal(Object.hasOwn(neon, "thinking_budget"), false);
    assert.deepEqual(neon, {
      responseMimeType: "application/json",
      thinkingConfig: { thinkingLevel: "HIGH" },
    });

    const hydrogen = buildGeminiGenerationConfig({
      model: "gemini-4-hydrogen",
      thinkingLevel: "XHIGH",
      temperature: 0.2,
      jsonMode: false,
    });
    assert.deepEqual(hydrogen, {
      thinkingConfig: { thinkingLevel: "HIGH" },
    });
  });

  it("sends that config from the chat Gemini call", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m17-gemini-"));
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(init.body) });
      return geminiResponse();
    };

    try {
      const flashBrain = createAiBrain({
        baseDir: tmpDir,
        getLiveContextSummary: liveContext,
        executeCodeword: () => null,
        handleNaturalCommand: async () => ({ ok: false }),
        fetchImpl,
      });
      flashBrain.updateAiConfig({
        provider: "gemini",
        geminiApiKey: "test-gemini-key",
        geminiModel: "gemini-3.8-flash",
      });
      const flashReply = await flashBrain.callAiBrain("kisa bir not al");
      assert.equal(flashReply.providerUsed, "Google Gemini (gemini-3.8-flash)");
      assert.equal(seen.length, 1);
      assert.match(seen[0].url, /models\/gemini-3\.8-flash:generateContent$/);
      assert.deepEqual(seen[0].body.generationConfig, {
        responseMimeType: "application/json",
        temperature: 0.6,
      });

      seen.length = 0;
      const neonDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m17-gemini4-"));
      const neonBrain = createAiBrain({
        baseDir: neonDir,
        getLiveContextSummary: liveContext,
        executeCodeword: () => null,
        handleNaturalCommand: async () => ({ ok: false }),
        fetchImpl,
      });
      neonBrain.updateAiConfig({
        provider: "gemini",
        geminiApiKey: "test-gemini-key",
        geminiModel: "gemini-4-neon",
      });
      const neonReply = await neonBrain.callAiBrain("kisa bir not al");
      assert.equal(neonReply.providerUsed, "Google Gemini (gemini-4-neon)");
      assert.equal(seen.length, 1);
      assert.match(seen[0].url, /models\/gemini-4-neon:generateContent$/);
      assert.deepEqual(seen[0].body.generationConfig, {
        responseMimeType: "application/json",
        thinkingConfig: { thinkingLevel: "HIGH" },
      });
      fs.rmSync(neonDir, { recursive: true, force: true });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
