const crypto = require("crypto");
const agentReachKb = require("../ai/agent-reach-kb");
const osintKb = require("../ai/osint-kb");
const osintLive = require("../ai/osint-live");
const neonOrchestrator = require("../ai/neon-orchestrator");
const { DEFAULT_GROK_MODEL, DEFAULT_GEMINI_MODEL, MODEL_NAME_RE } = require("../ai/brain");
const mobilePwa = require("./mobile-pwa");
const securityShowcase = require("./security-showcase");
const { createSecurityGuard } = require("./security");
const { sealSecret, isDpapiAvailable, DPAPI_PREFIX } = require("../core/dpapi-vault");
const taint = require("../ai/taint");
const { redactSecrets } = require("../ai/secret-shield");
const { createAuditLog, buildEntry, verifyChain } = require("../core/audit-log");

const BASELINE_SECURITY_HEADERS = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
});

const MAX_JSON_BODY_BYTES = 1024 * 1024;
const VALID_AI_PROVIDERS = new Set(["auto_cloud", "grok", "groq", "gemini", "ollama", "local"]);
const VALID_PERSONA_STYLES = new Set(["senin_tarzin", "demir_adam", "hacker_kanka"]);
const VALID_RUN_ACTIONS = new Set([
  "morning",
  "focus",
  "youtube_music",
  "open_url",
  "open_app",
  "speak",
  "temp_clean",
  "organize_downloads",
  "lock_screen",
  "set_countdown_alarm",
  "set_daily_alarm",
  "create_custom_skill",
  "self_check",
  "remember_fact",
  "trigger_codeword",
  "ram_boost",
  "cool_down",
  "capture_clipboard",
  "save_note",
  "status_voice_report",
  "agent_reach_read",
  "agent_reach_search",
  "osint_search",
  "osint_lookup",
  "run_weekly_report",
  "ops_run_command",
  "ops_check_url",
  "goliath_11d_status",
]);
const MAX_CHAT_ACTIONS = 5;
const MAX_UNTRUSTED_ITEMS = 3;
const MAX_UNTRUSTED_CHARS = 8000;
const DEMO_TAINT_TOOLS = ["open_url", "temp_clean", "remember_fact", "self_check"];
const CHAT_CONFIRMATION_REQUIRED_TOOLS = new Set([
  "temp_clean",
  "organize_downloads",
  "lock_screen",
  "cool_down",
  "create_custom_skill",
  "trigger_codeword",
]);
const CHAT_ALLOWED_TOOLS = new Set([
  "morning",
  "focus",
  "youtube_music",
  "open_url",
  "open_app",
  "set_countdown_alarm",
  "set_daily_alarm",
  "self_check",
  "remember_fact",
  "ram_boost",
  "capture_clipboard",
  "save_note",
  "status_voice_report",
  "agent_reach_read",
  "agent_reach_search",
  "osint_search",
  "osint_lookup",
  "run_weekly_report",
  "goliath_11d_status",
  ...CHAT_CONFIRMATION_REQUIRED_TOOLS,
]);

class HttpError extends Error {
  constructor(statusCode, message, extra = {}) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.extra = extra;
  }
}

function sha256CspToken(text) {
  const digest = crypto.createHash("sha256").update(String(text || ""), "utf8").digest("base64");
  return `'sha256-${digest}'`;
}

function decodeBasicHtmlEntities(str) {
  return String(str || "").replace(
    /&(quot|#0*34|#x0*22|#0*39|#x0*27|apos|lt|#0*60|#x0*3c|gt|#0*62|#x0*3e|amp|#0*38|#x0*26);/gi,
    (match, entity) => {
      const lower = entity.toLowerCase();
      if (lower === "quot" || /^#0*34$/.test(lower) || /^#x0*22$/.test(lower)) return '"';
      if (lower === "apos" || /^#0*39$/.test(lower) || /^#x0*27$/.test(lower)) return "'";
      if (lower === "lt" || /^#0*60$/.test(lower) || /^#x0*3c$/.test(lower)) return "<";
      if (lower === "gt" || /^#0*62$/.test(lower) || /^#x0*3e$/.test(lower)) return ">";
      if (lower === "amp" || /^#0*38$/.test(lower) || /^#x0*26$/.test(lower)) return "&";
      return match;
    }
  );
}

function buildHtmlCsp(html) {
  const source = (Buffer.isBuffer(html) ? html.toString("utf8") : String(html || "")).replace(/\r\n?/g, "\n");
  const scriptHashes = [];
  const scriptHashSet = new Set();
  const handlerHashes = [];
  const handlerHashSet = new Set();

  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let match;
  while ((match = scriptRe.exec(source)) !== null) {
    const attrs = match[1] || "";
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const token = sha256CspToken(match[2] || "");
    if (!scriptHashSet.has(token)) {
      scriptHashSet.add(token);
      scriptHashes.push(token);
    }
  }

  const strippedForHandlers = source.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "");
  const handlerRe = /\bon[a-z]+\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  while ((match = handlerRe.exec(strippedForHandlers)) !== null) {
    const rawVal = match[1] !== undefined ? match[1] : match[2] || "";
    const token = sha256CspToken(decodeBasicHtmlEntities(rawVal));
    if (!handlerHashSet.has(token)) {
      handlerHashSet.add(token);
      handlerHashes.push(token);
    }
  }

  const scriptSrcParts = ["'self'", ...scriptHashes];
  if (handlerHashes.length > 0) {
    scriptSrcParts.push("'unsafe-hashes'", ...handlerHashes);
  }

  return [
    "default-src 'self'",
    `script-src ${scriptSrcParts.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

// Goliath sayfaları belgeledikleri harici script/font kaynaklarını ister.
// Ana panel ve /mobile bu hostları almaz; script-src 'unsafe-inline' eklenmez.
const GOLIATH_LAB_CSP_HOSTS = Object.freeze({
  "script-src": ["https://cdn.tailwindcss.com"],
  "style-src": ["https://fonts.googleapis.com"],
  "font-src": ["https://fonts.gstatic.com"],
});
const GOLIATH_11D_CSP_HOSTS = Object.freeze({
  "script-src": ["https://www.gstatic.com"],
});

function extendCsp(csp, extraByDirective) {
  const extras = extraByDirective || {};
  return String(csp || "")
    .split("; ")
    .map((part) => {
      const directive = part.split(" ")[0];
      const hosts = extras[directive];
      if (!Array.isArray(hosts) || hosts.length === 0) return part;
      return `${part} ${hosts.join(" ")}`;
    })
    .join("; ");
}

function goliathCsp(html, extraByDirective) {
  return extendCsp(buildHtmlCsp(html), extraByDirective);
}

function sendHtml(res, html, cspHeader) {
  if (res.writableEnded || res.destroyed) return;
  const buf = Buffer.isBuffer(html) ? html : Buffer.from(String(html || ""), "utf8");
  res.writeHead(200, {
    ...BASELINE_SECURITY_HEADERS,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": buf.length,
    "Cache-Control": "no-cache",
    "Content-Security-Policy": cspHeader || buildHtmlCsp(buf),
  });
  res.end(buf);
}

// Public demo: only these read-only GET APIs; every write and host-level endpoint is refused.
// Public demo: only the security showcase page and its endpoints; everything else is refused.
const DEMO_ALLOWED = new Set([
  "GET /",
  "GET /api/status",
  "GET /api/security",
  "GET /api/demo/security",
  "POST /api/demo/pin",
  "POST /api/demo/injection-check",
  "POST /api/demo/redact",
  "POST /api/demo/audit",
]);

function isDemoMode() {
  return process.env.ARGUS_DEMO_MODE === "1";
}

function isDemoAllowed(method, pathname) {
  let m = String(method || "GET").toUpperCase();
  if (m === "HEAD") m = "GET";
  return DEMO_ALLOWED.has(`${m} ${String(pathname || "/")}`);
}

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    ...BASELINE_SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let ended = false;

    const cleanup = () => {
      req.off?.("data", onData);
      req.off?.("end", onEnd);
      req.off?.("error", onError);
      req.off?.("aborted", onAborted);
      req.off?.("close", onClose);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        req.pause?.();
        fail(
          new HttpError(413, "Payload Too Large (1 MB sınırı aşıldı).", {
            connectionClose: true,
          })
        );
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      ended = true;
      if (settled) return;
      settled = true;
      cleanup();
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new HttpError(400, "JSON nesnesi bekleniyor."));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, "Geçersiz JSON gövdesi."));
      }
    };

    const onAborted = () => fail(new HttpError(400, "İstek gövdesi kesildi."));
    const onError = () => fail(new HttpError(400, "İstek okuma hatası."));
    const onClose = () => {
      if (!ended && !settled) {
        fail(new HttpError(400, "İstek tamamlanmadan kapandı."));
      }
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}

function createRouter(deps) {
  const {
    staticCache,
    eventBus,
    storage,
    systemMonitor,
    automation,
    speechQueue,
    notesService,
    tasksService,
    securityGuard,
    agentOps,
    getBrain,
    getActivePort,
    getAutopilotLog,
    addAutopilotLog,
    getProactiveAlerts,
    getPlugins,
    createCustomSkill,
    deletePlugin,
    runPluginById,
    getAlarms,
    createAlarmRecord,
    toggleAlarm,
    deleteAlarm,
    executeCodeword,
    executeAction,
    handleNaturalCommand,
    batPath,
  } = deps;

  const mobileCsp = buildHtmlCsp(mobilePwa.MOBILE_APP_HTML);
  let cachedIndexBuf = null;
  let cachedIndexCsp = null;
  const showcaseCsp = buildHtmlCsp(securityShowcase.SHOWCASE_HTML);
  const taintTracker = deps.taintTracker || taint.createTaintTracker();
  const auditLog = deps.auditLog || createAuditLog();
  let demoGuard = null;
  // Separate guard so the showcase PIN never touches the real one; random PIN, 5 tries per minute per IP.
  function getDemoGuard() {
    if (!demoGuard) {
      demoGuard = createSecurityGuard({
        initialConfig: {
          pin: String(crypto.randomInt(100000, 1000000)) + crypto.randomBytes(4).toString("hex"),
          rateLimitMaxFailures: 5,
          rateLimitWindowMs: 60 * 1000,
        },
      });
    }
    return demoGuard;
  }
  function requireDemo() {
    if (!isDemoMode()) throw new HttpError(404, "Not Found");
  }
  // Phone bridge for the mobile PWA: in-memory only, lost on restart by design.
  const phoneDevices = new Map();
  const phoneCommands = [];
  let sharedClipboard = null;
  const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

  const routes = {
    "/": {
      GET: async (_req, res) => {
        if (isDemoMode()) {
          sendHtml(res, securityShowcase.SHOWCASE_HTML, showcaseCsp);
          return;
        }
        if (typeof staticCache.getAsset === "function") {
          const asset = await staticCache.getAsset();
          if (!asset) {
            res.writeHead(500, { ...BASELINE_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
            res.end("index.html bulunamadi");
            return;
          }
          if (asset !== cachedIndexBuf) {
            cachedIndexBuf = asset;
            cachedIndexCsp = buildHtmlCsp(asset);
          }
          sendHtml(res, asset, cachedIndexCsp);
          return;
        }
        await staticCache.serve(res);
      },
    },
    "/mobile": {
      GET: async (_req, res) => {
        sendHtml(res, mobilePwa.MOBILE_APP_HTML, mobileCsp);
      },
    },
    "/goliath-11d": {
      GET: async (_req, res) => {
        const fs = require("fs");
        const path = require("path");
        const html = fs.readFileSync(path.join(__dirname, "../goliath/goliath-living-11d.html"), "utf8");
        sendHtml(res, html, goliathCsp(html, GOLIATH_11D_CSP_HOSTS));
      },
    },
    "/goliath-lab": {
      GET: async (_req, res) => {
        const fs = require("fs");
        const path = require("path");
        const html = fs.readFileSync(path.join(__dirname, "../goliath/goliath-v4.0.html"), "utf8");
        sendHtml(res, html, goliathCsp(html, GOLIATH_LAB_CSP_HOSTS));
      },
    },
    "/manifest.json": {
      GET: async (_req, res) => {
        res.writeHead(200, {
          "Content-Type": "application/manifest+json; charset=utf-8",
          "Cache-Control": "no-cache",
        });
        res.end(mobilePwa.MANIFEST_JSON);
      },
    },
    "/sw.js": {
      GET: async (_req, res) => {
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Service-Worker-Allowed": "/",
          "Cache-Control": "no-cache",
        });
        res.end(mobilePwa.SERVICE_WORKER_JS);
      },
    },
    "/icon.svg": {
      GET: async (_req, res) => {
        res.writeHead(200, {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Cache-Control": "public, max-age=86400",
        });
        res.end(mobilePwa.ICON_SVG);
      },
    },
    "/api/reach": {
      GET: async (_req, res, reqUrl) => {
        const channel = String(reqUrl.searchParams.get("channel") || "").trim();
        const action = String(reqUrl.searchParams.get("action") || "").trim();
        const target = String(reqUrl.searchParams.get("target") || reqUrl.searchParams.get("url") || "").trim();
        const query = String(reqUrl.searchParams.get("q") || reqUrl.searchParams.get("query") || "").trim();
        const limit = Number(reqUrl.searchParams.get("limit") || 5);
        if (!channel && !action && !target && !query) {
          sendJson(res, 200, {
            ok: true,
            schema_version: agentReachKb.SCHEMA_VERSION,
            channels: agentReachKb.CHANNELS,
          });
          return;
        }
        const effectiveChannel = channel || (target ? "auto" : "web");
        const effectiveAction = action || (target ? "read" : "search");
        const envelope = await agentReachKb.runReachAction(effectiveChannel, effectiveAction, {
          target,
          query,
          limit,
        });
        sendJson(res, envelope.ok ? 200 : 400, envelope);
      },
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        const channel = typeof body.channel === "string" && body.channel.trim() ? body.channel.trim() : body.target || body.url ? "auto" : "web";
        const action = typeof body.action === "string" && body.action.trim() ? body.action.trim() : body.target || body.url ? "read" : "search";
        const params = body.params && typeof body.params === "object" && !Array.isArray(body.params)
          ? body.params
          : {
              target: body.target || body.url || "",
              query: body.query || body.q || "",
              limit: body.limit,
            };
        const envelope = await agentReachKb.runReachAction(channel, action, params);
        sendJson(res, envelope.ok ? 200 : 400, envelope);
      },
    },
    "/api/osint": {
      GET: async (_req, res, reqUrl) => {
        const q = String(reqUrl.searchParams.get("q") || reqUrl.searchParams.get("query") || "").trim();
        const category = String(reqUrl.searchParams.get("category") || "").trim();
        const rawLimit = Number(reqUrl.searchParams.get("limit") || 18);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, rawLimit)) : 18;
        const includeDeprecated = ["1", "true"].includes(
          String(reqUrl.searchParams.get("includeDeprecated") || "").toLowerCase()
        );
        const overview = osintKb.listCategories();
        if (!q && !category) {
          sendJson(res, 200, { ok: true, ...overview });
          return;
        }
        const searched = osintKb.searchTools(q, { category, limit, includeDeprecated });
        sendJson(res, 200, { ok: true, ...overview, ...searched });
      },
    },
    "/api/osint/lookup": {
      GET: async (_req, res, reqUrl) => {
        const target = String(
          reqUrl.searchParams.get("target") ||
          reqUrl.searchParams.get("q") ||
          reqUrl.searchParams.get("query") ||
          ""
        ).trim();
        const type = String(reqUrl.searchParams.get("type") || "").trim();
        const result = await osintLive.runLiveOsintLookup(target, { type });
        sendJson(res, result.ok ? 200 : 400, result);
      },
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        const target = String(body.target || body.q || body.query || "").trim();
        const type = typeof body.type === "string" ? body.type.trim() : "";
        const result = await osintLive.runLiveOsintLookup(target, { type });
        sendJson(res, result.ok ? 200 : 400, result);
      },
    },
    "/api/orchestrate": {
      GET: async (_req, res, reqUrl) => {
        const rawLimit = reqUrl?.searchParams?.get("limit");
        const parsedLimit = rawLimit !== null && rawLimit !== "" ? Number(rawLimit) : undefined;
        const history = neonOrchestrator.getSwarmRunHistory(
          Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}
        );
        sendJson(res, 200, {
          ok: true,
          modes: ["neon", "swarm", "swarm_history", "swarm_replay", "readiness_check"],
          tiers: neonOrchestrator.MODEL_TIERS,
          stepThinkingLevels: neonOrchestrator.STEP_THINKING_LEVELS,
          readOnlyWorkerTools: [...neonOrchestrator.READ_ONLY_WORKER_TOOLS],
          mutatingOrOutboundTools: [...neonOrchestrator.MUTATING_OR_OUTBOUND_TOOLS],
          swarm: neonOrchestrator.getSwarmCapabilities(),
          historyCount: history.length,
          historyMaxEntries: neonOrchestrator.SWARM_DEFAULTS.maxHistoryEntries,
          history,
        });
      },
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        if (body.mode === "readiness_check") {
          sendJson(res, 200, {
            ok: true,
            ...neonOrchestrator.evaluateUnattendedReadiness(body),
          });
          return;
        }
        if (body.mode === "swarm_history") {
          if (body.action === "clear" || body.clear === true) {
            const cleared = neonOrchestrator.clearSwarmRunHistory();
            sendJson(res, 200, {
              ok: true,
              mode: "swarm_history",
              cleared: cleared.cleared,
              count: 0,
              maxEntries: neonOrchestrator.SWARM_DEFAULTS.maxHistoryEntries,
              history: [],
            });
            return;
          }
          const history = neonOrchestrator.getSwarmRunHistory(
            body.limit !== undefined ? { limit: body.limit } : {}
          );
          sendJson(res, 200, {
            ok: true,
            mode: "swarm_history",
            count: history.length,
            maxEntries: neonOrchestrator.SWARM_DEFAULTS.maxHistoryEntries,
            history,
          });
          return;
        }
        if (body.mode === "swarm_replay") {
          try {
            const replayRes = await neonOrchestrator.replaySwarmRun({
              runId: typeof body.runId === "string" ? body.runId : "latest",
              maxConcurrency: body.maxConcurrency,
              sliceTimeoutMs: body.sliceTimeoutMs,
              providerPolicy: body.providerPolicy,
              humanApproved: body.humanApproved === true,
              recordHistory: body.recordHistory !== false,
            });
            sendJson(res, replayRes.ok ? 200 : replayRes.notFound ? 404 : 400, replayRes);
            return;
          } catch (err) {
            throw new HttpError(400, err?.message || "Swarm tekrar oynatma hatası.");
          }
        }
        try {
          const result =
            body.mode === "swarm"
              ? await neonOrchestrator.runSwarmOrchestration({
                  workOrder: body.workOrder,
                  slices: body.slices,
                  workers: body.workers,
                  maxConcurrency: body.maxConcurrency,
                  sliceTimeoutMs: body.sliceTimeoutMs,
                  providerPolicy: body.providerPolicy,
                  humanApproved: body.humanApproved === true,
                })
              : await neonOrchestrator.runNeonOrchestration({
                  workOrder: body.workOrder,
                  slices: body.slices,
                  humanApproved: body.humanApproved === true,
                });
          sendJson(res, result.ok ? 200 : 400, result);
        } catch (err) {
          throw new HttpError(400, err?.message || "Geçersiz orkestrasyon iş emri.");
        }
      },
    },
    "/api/stream": {
      GET: async (req, res) => {
        eventBus.addSseClient(req, res);
      },
    },
    "/api/architecture": {
      GET: async (_req, res) => {
        const procs = await systemMonitor.getTopRamProcesses(false);
        sendJson(res, 200, {
          version: "TEPEGÖZ v6.1 Mikro-Çekirdek",
          pid: process.pid,
          nodeVersion: process.version,
          processUptimeSec: Math.round(process.uptime()),
          modules: [
            "src/core/event-bus.js (Olay Güdümlü SSE Stream)",
            "src/core/storage.js (Atomik JSON Yazma Motoru)",
            "src/api/router.js (Modüler HTTP Yönlendirici)",
            "src/api/static-cache.js (Önbellekli SPA Sunumu)",
            "src/api/security.js (Origin & Opsiyonel LAN PIN Koruması)",
            "src/services/notes-service.js (Not & Pano Kasası)",
            "src/services/system-monitor.js (Hızlı Tasklist & EmptyWorkingSet)",
            "src/services/speech-queue.js (FIFO Ses Sentezleme Kuyruğu)",
            "src/services/automation.js (Windows & Dosya Otomasyonu)",
            "src/services/agent-ops.js (Güvenli Sistem & Endpoint Denetimi)",
            "src/ai/brain.js (Çoklu AI & Dijital İkiz Beyni)",
          ],
          eventBus: eventBus.getStats(),
          storage: storage.getStorageStats(),
          speechQueue: speechQueue.getSpeechStats(),
          staticCache: staticCache.getStats(),
          topProcesses: procs,
        });
      },
    },
    "/api/status": {
      GET: async (_req, res) => {
        const brain = getBrain();
        const tel = systemMonitor.getSystemTelemetry(getActivePort());
        const aiCfg = brain.getAiConfig();
        const twin = brain.getTwinProfile();
        const providerHealth =
          typeof brain.getProviderHealth === "function" ? brain.getProviderHealth() : null;
        sendJson(res, 200, {
          ok: true,
          ...tel,
          autoStartEnabled: automation.isAutoStartEnabled(),
          autopilotActive: process.env.ARGUS_AUTOPILOT !== "0",
          autopilotLog: getAutopilotLog(),
          personaStyle: aiCfg.personaStyle,
          aiProvider:
            aiCfg.provider === "grok" && aiCfg.grokApiKey && !providerHealth?.grok?.onCooldown
              ? `xAI Grok (${aiCfg.grokModel || DEFAULT_GROK_MODEL})`
              : aiCfg.provider === "ollama"
              ? "Yerel Ollama"
              : aiCfg.provider === "local"
              ? "Yerel Hızlı Motor"
              : aiCfg.geminiApiKey && !providerHealth?.gemini?.onCooldown
              ? `Google Gemini (${aiCfg.geminiModel || DEFAULT_GEMINI_MODEL})`
              : aiCfg.grokApiKey && !providerHealth?.grok?.onCooldown
              ? `xAI Grok (${aiCfg.grokModel || DEFAULT_GROK_MODEL})`
              : "Bulut AI (Hızlı)",
          aiProviderHealth: providerHealth,
          twinName: twin.assistantName,
          serverTime: new Date().toISOString(),
        });
      },
    },
    "/api/devices": {
      GET: async (_req, res) => {
        sendJson(res, 200, { ok: true, devices: [...phoneDevices.values()] });
      },
    },
    "/api/devices/heartbeat": {
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
        if (!DEVICE_ID_RE.test(deviceId)) throw new HttpError(400, "Gecersiz cihaz kimligi.");
        if (!phoneDevices.has(deviceId) && phoneDevices.size >= 20) throw new HttpError(429, "Cok fazla cihaz.");
        const pct = Number(body.batteryPct);
        phoneDevices.set(deviceId, {
          deviceId,
          name: String(body.name || "Telefon").slice(0, 60),
          platform: body.platform === "ios" ? "ios" : "android",
          batteryPct: Number.isFinite(pct) && pct >= 0 && pct <= 100 ? Math.round(pct) : null,
          charging: typeof body.charging === "boolean" ? body.charging : null,
          appVersion: String(body.appVersion || "").slice(0, 20),
          lastSeen: new Date().toISOString(),
        });
        const commands = [];
        for (let i = phoneCommands.length - 1; i >= 0; i--) {
          const c = phoneCommands[i];
          if (!c.deviceId || c.deviceId === deviceId) {
            commands.unshift(c);
            phoneCommands.splice(i, 1);
          }
        }
        sendJson(res, 200, { ok: true, commands, sharedClipboard });
      },
    },
    "/api/devices/ack": {
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, id: String(body.id || "").slice(0, 64) });
      },
    },
    "/api/devices/clipboard": {
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        const text = typeof body.text === "string" ? body.text.trim().slice(0, 4000) : "";
        if (!text) throw new HttpError(400, "Bos pano metni.");
        const source = body.source === "pc" ? "pc" : "phone";
        sharedClipboard = { text, source, at: new Date().toISOString() };
        if (body.saveNote && notesService && typeof notesService.addNote === "function") {
          await notesService.addNote(text, "Telefon");
        }
        sendJson(res, 200, { ok: true, sharedClipboard });
      },
    },
    "/api/ops/health": {
      POST: async (req, res) => {
        if (!agentOps) throw new HttpError(503, "Agent ops hazır değil.");
        const body = await readJsonBody(req);
        sendJson(res, 200, await agentOps.checkEndpointHealth(body.url));
      },
    },
    "/api/processes": {
      GET: async (_req, res, reqUrl) => {
        const procs = await systemMonitor.getTopRamProcesses(
          reqUrl.searchParams.get("fresh") === "1"
        );
        sendJson(res, 200, { processes: procs });
      },
    },
    "/api/ram-boost": {
      POST: async (req, res) => {
        await readJsonBody(req);
        sendJson(res, 200, await systemMonitor.runRamBoost(addAutopilotLog));
      },
    },
    "/api/cool-down": {
      POST: async (req, res) => {
        await readJsonBody(req);
        sendJson(res, 200, await systemMonitor.runThermalCoolDown(addAutopilotLog));
      },
    },
    "/api/notes": {
      GET: async (_req, res) => {
        sendJson(res, 200, { notes: notesService.listNotes() });
      },
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text) {
          throw new HttpError(400, "Not metni boş olamaz.");
        }
        const source = typeof body.source === "string" && body.source.trim() ? body.source : "Hızlı Not";
        const item = await notesService.addNote(text, source);
        sendJson(res, 201, { ok: true, note: item, notes: notesService.listNotes() });
      },
      DELETE: async (_req, res, reqUrl) => {
        const id = reqUrl.searchParams.get("id");
        const result = await notesService.deleteNote(id);
        if (!result.ok) {
          throw new HttpError(result.status || 400, result.error);
        }
        sendJson(res, 200, { ok: true, notes: result.notes });
      },
    },
    "/api/tasks": {
      GET: async (_req, res) => {
        if (!tasksService) throw new HttpError(503, "Görev servisi hazır değil.");
        sendJson(res, 200, { ok: true, tasks: tasksService.listTasks() });
      },
      POST: async (req, res) => {
        if (!tasksService) throw new HttpError(503, "Görev servisi hazır değil.");
        const body = await readJsonBody(req);
        const text = typeof body.text === "string" ? body.text : "";
        const result = await tasksService.addTask(text, body.done === true);
        if (!result.ok) throw new HttpError(result.status || 400, result.error);
        sendJson(res, 201, result);
      },
      PATCH: async (req, res) => {
        if (!tasksService) throw new HttpError(503, "Görev servisi hazır değil.");
        const body = await readJsonBody(req);
        if (body.done !== undefined && typeof body.done !== "boolean") {
          throw new HttpError(400, "done alanı boolean olmalıdır.");
        }
        const result = await tasksService.setDone(body.id, body.done);
        if (!result.ok) throw new HttpError(result.status || 400, result.error);
        sendJson(res, 200, result);
      },
      DELETE: async (_req, res, reqUrl) => {
        if (!tasksService) throw new HttpError(503, "Görev servisi hazır değil.");
        const result = await tasksService.deleteTask(reqUrl.searchParams.get("id"));
        if (!result.ok) throw new HttpError(result.status || 400, result.error);
        sendJson(res, 200, result);
      },
    },
    "/api/notes/clipboard": {
      POST: async (req, res) => {
        await readJsonBody(req);
        const resClip = await notesService.captureClipboard();
        sendJson(res, 200, { ...resClip, notes: notesService.listNotes() });
      },
    },
    "/api/proactive": {
      GET: async (_req, res, reqUrl) => {
        const refresh = reqUrl.searchParams.get("refresh") === "1";
        sendJson(res, 200, { alerts: getProactiveAlerts(refresh) });
      },
    },
    "/api/twin": {
      GET: async (_req, res) => {
        sendJson(res, 200, getBrain().getTwinProfile());
      },
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        if (body.roastMode !== undefined && typeof body.roastMode !== "boolean") {
          throw new HttpError(400, "roastMode boolean olmalıdır.");
        }
        const brain = getBrain();
        const twin = brain.getTwinProfile();
        if (!Array.isArray(twin.catchphrases)) twin.catchphrases = [];
        if (!Array.isArray(twin.personalFacts)) twin.personalFacts = [];

        if (typeof body.assistantName === "string" && body.assistantName.trim()) {
          twin.assistantName = body.assistantName.trim().slice(0, 40);
        }
        if (typeof body.userNickname === "string" && body.userNickname.trim()) {
          twin.userNickname = body.userNickname.trim().slice(0, 30);
        }
        if (typeof body.vibe === "string" && body.vibe.trim()) {
          twin.vibe = body.vibe.trim().slice(0, 160);
        }
        if (typeof body.roastMode === "boolean") {
          twin.roastMode = body.roastMode;
        }
        if (typeof body.addPhrase === "string" && body.addPhrase.trim()) {
          const phrase = body.addPhrase.trim().slice(0, 60);
          if (!twin.catchphrases.includes(phrase)) twin.catchphrases.unshift(phrase);
          twin.catchphrases = twin.catchphrases.slice(0, 30);
        }
        if (typeof body.removePhrase === "string" && body.removePhrase) {
          twin.catchphrases = twin.catchphrases.filter((p) => p !== body.removePhrase);
        }
        if (typeof body.addFact === "string" && body.addFact.trim()) {
          const fact = body.addFact.trim().slice(0, 120);
          if (!twin.personalFacts.includes(fact)) twin.personalFacts.unshift(fact);
          twin.personalFacts = twin.personalFacts.slice(0, 30);
        }
        if (typeof body.removeFact === "string" && body.removeFact) {
          twin.personalFacts = twin.personalFacts.filter((f) => f !== body.removeFact);
        }
        brain.saveTwinProfile();
        addAutopilotLog("Dijital İkiz Güncellendi", "Yeni karakter/hafıza kaydı alındı.");
        eventBus.broadcast("twin_updated", { twin });
        sendJson(res, 200, { ok: true, twinProfile: twin });
      },
    },
    "/api/plugins": {
      GET: async (_req, res) => {
        sendJson(res, 200, { plugins: getPlugins() });
      },
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!name) {
          throw new HttpError(400, "Modül adı boş olamaz.");
        }
        const plugin = await createCustomSkill({ ...body, name }, "Kullanıcı Ekledi");
        sendJson(res, 201, { ok: true, plugin, plugins: getPlugins() });
      },
      DELETE: async (_req, res, reqUrl) => {
        const id = reqUrl.searchParams.get("id");
        const result = await deletePlugin(id);
        if (!result.ok) {
          throw new HttpError(result.status || 400, result.error);
        }
        sendJson(res, 200, { ok: true, plugins: result.plugins });
      },
    },
    "/api/plugins/run": {
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        const id = typeof body.id === "string" ? body.id.trim() : "";
        if (!id) {
          throw new HttpError(400, "Modül ID gerekli.");
        }
        const result = runPluginById(id);
        if (!result.ok) {
          throw new HttpError(result.status || 404, result.message || "Modül bulunamadı.");
        }
        sendJson(res, 200, result);
      },
    },
    "/api/ai-config": {
      GET: async (_req, res) => {
        const brain = getBrain();
        const cfg = brain.getAiConfig();
        const providerHealth =
          typeof brain.getProviderHealth === "function" ? brain.getProviderHealth() : {};
        sendJson(res, 200, {
          provider: cfg.provider,
          hasGrokKey: Boolean(cfg.grokApiKey),
          hasGeminiKey: Boolean(cfg.geminiApiKey),
          hasGroqKey: Boolean(cfg.groqApiKey),
          grokModel: cfg.grokModel || DEFAULT_GROK_MODEL,
          geminiModel: cfg.geminiModel || DEFAULT_GEMINI_MODEL,
          groqModel: cfg.groqModel || "qwen/qwen3.8-27b",
          ollamaModel: cfg.ollamaModel,
          enableOllamaFallback: Boolean(cfg.enableOllamaFallback),
          personaStyle: cfg.personaStyle,
          customPersona: cfg.customPersona,
          providerHealth,
        });
      },
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        if (body.provider !== undefined && !VALID_AI_PROVIDERS.has(body.provider)) {
          throw new HttpError(400, "Geçersiz AI sağlayıcı (auto_cloud|grok|groq|gemini|ollama|local).");
        }
        if (body.personaStyle !== undefined && !VALID_PERSONA_STYLES.has(body.personaStyle)) {
          throw new HttpError(400, "Geçersiz karakter stili.");
        }
        if (
          body.grokModel !== undefined &&
          (typeof body.grokModel !== "string" || !MODEL_NAME_RE.test(body.grokModel.trim()))
        ) {
          throw new HttpError(400, "Geçersiz Grok model adı.");
        }
        if (
          body.geminiModel !== undefined &&
          (typeof body.geminiModel !== "string" || !MODEL_NAME_RE.test(body.geminiModel.trim()))
        ) {
          throw new HttpError(400, "Geçersiz Gemini model adı.");
        }
        const brain = getBrain();
        const updated = brain.updateAiConfig(body);
        const providerHealth =
          typeof brain.getProviderHealth === "function" ? brain.getProviderHealth() : {};
        addAutopilotLog(
          "AI & Karakter Güncellendi",
          `Motor: ${updated.provider} • Tarz: ${updated.personaStyle}`
        );
        sendJson(res, 200, {
          ok: true,
          provider: updated.provider,
          personaStyle: updated.personaStyle,
          hasGrokKey: Boolean(updated.grokApiKey),
          hasGeminiKey: Boolean(updated.geminiApiKey),
          hasGroqKey: Boolean(updated.groqApiKey),
          grokModel: updated.grokModel || DEFAULT_GROK_MODEL,
          geminiModel: updated.geminiModel || DEFAULT_GEMINI_MODEL,
          groqModel: updated.groqModel || "qwen/qwen3.8-27b",
          ollamaModel: updated.ollamaModel,
          enableOllamaFallback: Boolean(updated.enableOllamaFallback),
          providerHealth,
        });
      },
    },
    "/api/chat": {
      GET: async (_req, res) => {
        const brain = typeof getBrain === "function" ? getBrain() : null;
        const messages =
          brain && typeof brain.getChatHistory === "function" ? brain.getChatHistory() : [];
        sendJson(res, 200, { ok: true, messages });
      },
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        const message = typeof body.message === "string" ? body.message.trim() : "";
        if (!message) {
          sendJson(res, 400, { ok: false, error: "Mesaj boş olamaz.", reply: "Mesaj boş olamaz." });
          return;
        }

        const cwResult = executeCodeword(message);
        if (cwResult) {
          if (body.speak !== false) speechQueue.enqueueSpeech(cwResult.reply);
          sendJson(res, 200, {
            ok: true,
            providerUsed: `Şifreli Tetikleyici (${cwResult.code})`,
            reply: cwResult.reply,
            executedTools: [{ tool: `codeword:${cwResult.code}`, result: cwResult }],
          });
          return;
        }

        const untrustedItems = (Array.isArray(body.untrustedContent) ? body.untrustedContent : [])
          .slice(0, MAX_UNTRUSTED_ITEMS)
          .filter((u) => u && typeof u.text === "string" && u.text.trim())
          .map((u, i) => {
            const source = taint.UNTRUSTED_SOURCES.includes(u.source) ? u.source : "external";
            return neonOrchestrator.wrapUntrustedInput({
              id: `untrusted_${i + 1}`,
              source,
              content: u.text.slice(0, MAX_UNTRUSTED_CHARS),
            });
          });
        for (const u of untrustedItems) taintTracker.mark(u.source);

        const brainRef = getBrain();
        const scanned = neonOrchestrator.detectPromptInjection(message);
        const untrustedHits = untrustedItems.filter((u) => u.injectionSuspected);
        const injectionScan = {
          detected: scanned.detected || untrustedHits.length > 0,
          patterns: [...scanned.patterns, ...untrustedHits.flatMap((u) => u.detectedPatterns)],
        };
        if (injectionScan.detected) {
          addAutopilotLog(
            "⚠️ Prompt Enjeksiyon Uyarısı",
            `Şüpheli istem kalıbı algılandı (${injectionScan.patterns.length} kural); yan etkili araçlar kilitlendi.`
          );
        } else {
          brainRef.learnFromUserMessage(message);
        }

        const brainInput = untrustedItems.length
          ? `${message}\n\n${untrustedItems.map((u) => u.wrappedBlock).join("\n")}`
          : message;
        const brain = await brainRef.callAiBrain(brainInput);
        if (Array.isArray(brain.rateLimitedProviders) && brain.rateLimitedProviders.length > 0) {
          addAutopilotLog(
            "⚡ AI Kota/Limit Yedek Motoru",
            `Limit dolan sağlayıcı: ${brain.rateLimitedProviders.join(", ")} -> ${brain.providerUsed} devrede.`
          );
        }

        const executedTools = [];
        const pendingActions = [];
        const blockedTools = [];
        const confirmed = body.confirmActions === true || body.humanApproved === true;

        if (!brain.alreadyExecuted && Array.isArray(brain.actions)) {
          const boundedActions = brain.actions.slice(0, MAX_CHAT_ACTIONS);
          if (brain.actions.length > MAX_CHAT_ACTIONS) {
            blockedTools.push({
              tool: "*",
              reason: `action_limit_exceeded_max_${MAX_CHAT_ACTIONS}`,
            });
          }

          for (const act of boundedActions) {
            const toolName = typeof act?.tool === "string" ? act.tool.trim() : "";
            if (!toolName || toolName === "none") continue;
            const safeArgs =
              act.args && typeof act.args === "object" && !Array.isArray(act.args) ? act.args : {};

            if (!CHAT_ALLOWED_TOOLS.has(toolName)) {
              blockedTools.push({ tool: toolName, reason: "tool_not_allowed_in_chat" });
              auditLog.append({ tool: toolName, decision: "blocked", reason: "tool_not_allowed_in_chat", args: safeArgs });
              addAutopilotLog("🛡️ Chat Araç Engeli", `Yetkisiz LLM araç çağrısı reddedildi: ${toolName}`);
              continue;
            }

            const decision = taint.decideToolCall({
              tool: toolName,
              tainted: taintTracker.isTainted(),
              injectionDetected: injectionScan.detected,
              confirmed,
              confirmationTools: CHAT_CONFIRMATION_REQUIRED_TOOLS,
            });
            if (!decision.allow) {
              pendingActions.push({ tool: toolName, args: safeArgs, reason: decision.reason });
              auditLog.append({ tool: toolName, decision: "pending", reason: decision.reason, args: safeArgs });
              continue;
            }

            const result = await executeAction(toolName, safeArgs);
            executedTools.push({ tool: toolName, result });
            auditLog.append({ tool: toolName, decision: "executed", reason: decision.reason, args: safeArgs });
            if (taint.UNTRUSTED_SOURCE_TOOLS.has(toolName)) taintTracker.mark(toolName);
          }
        }

        brainRef.pushChatHistory(message, brain.reply);
        if (body.speak !== false) speechQueue.enqueueSpeech(brain.reply);

        sendJson(res, 200, {
          ok: true,
          providerUsed: brain.providerUsed,
          reply: brain.reply,
          executedTools,
          ...(brain.fallbackTriggered ? { fallbackTriggered: true } : {}),
          ...(Array.isArray(brain.rateLimitedProviders) && brain.rateLimitedProviders.length > 0
            ? { rateLimitedProviders: brain.rateLimitedProviders }
            : {}),
          ...(pendingActions.length > 0 ? { approvalRequired: true, pendingActions } : {}),
          ...(blockedTools.length > 0 ? { blockedTools } : {}),
          ...(injectionScan.detected ? { injectionWarning: true } : {}),
          taint: taintTracker.status(),
          ...(brain.secretsRedacted > 0 ? { secretsRedacted: brain.secretsRedacted } : {}),
        });
      },
    },
    "/api/audit": {
      GET: async (_req, res, reqUrl) => {
        const limit = Number(reqUrl?.searchParams?.get("limit")) || 50;
        sendJson(res, 200, { ok: true, verify: auditLog.verify(), entries: auditLog.list(limit) });
      },
    },
    "/api/taint": {
      GET: async (_req, res) => {
        sendJson(res, 200, { ok: true, ...taintTracker.status() });
      },
      // The user has reviewed the external content and trusts the conversation again.
      DELETE: async (_req, res) => {
        taintTracker.clear();
        addAutopilotLog("🧼 Kaynak Etiketi Temizlendi", "Kullanıcı dış içerik etiketini kaldırdı.");
        sendJson(res, 200, { ok: true, ...taintTracker.status() });
      },
    },
    "/api/autostart": {
      GET: async (_req, res) => {
        sendJson(res, 200, {
          enabled: automation.isAutoStartEnabled(),
          path: automation.STARTUP_CMD_PATH,
        });
      },
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        if (typeof body.enabled !== "boolean") {
          throw new HttpError(400, "enabled alanı boolean olmalıdır.");
        }
        sendJson(res, 200, automation.setAutoStart(body.enabled, batPath, addAutopilotLog));
      },
    },
    "/api/downloads": {
      GET: async (_req, res) => {
        sendJson(res, 200, automation.scanDownloads());
      },
      POST: async (req, res) => {
        await readJsonBody(req);
        sendJson(res, 200, automation.organizeDownloads(addAutopilotLog));
      },
    },
    "/api/command": {
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        const command = typeof body.command === "string" ? body.command.trim() : "";
        if (!command) {
          throw new HttpError(400, "Komut boş olamaz.", { message: "Komut boş olamaz." });
        }
        sendJson(res, 200, await handleNaturalCommand(command));
      },
    },
    "/api/alarms": {
      GET: async (_req, res) => {
        sendJson(res, 200, { alarms: getAlarms() });
      },
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        const type = body.type === undefined ? "daily" : String(body.type).trim();
        if (type !== "daily" && type !== "countdown") {
          throw new HttpError(400, "Geçersiz alarm tipi (daily|countdown).");
        }
        if (type === "daily") {
          const time = typeof body.time === "string" ? body.time.trim() : "";
          if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
            throw new HttpError(400, "Geçersiz saat formatı (HH:MM bekleniyor).");
          }
        } else {
          const mins = Number(body.minutes);
          if (!Number.isFinite(mins) || mins < 1 || mins > 1440) {
            throw new HttpError(400, "Geçersiz dakika değeri (1-1440 arası olmalı).");
          }
        }
        if (body.autoAction === "custom_url") {
          const customUrl = typeof body.customUrl === "string" ? body.customUrl.trim() : "";
          if (!/^https?:\/\/[^\s"'`<>]+$/i.test(customUrl)) {
            throw new HttpError(400, "Geçersiz özel URL (http/https bekleniyor).");
          }
        }
        const newAlarm = await createAlarmRecord({ ...body, type });
        sendJson(res, 201, { ok: true, alarm: newAlarm, alarms: getAlarms() });
      },
      PATCH: async (req, res) => {
        const body = await readJsonBody(req);
        const id = typeof body.id === "string" ? body.id.trim() : "";
        if (!id) {
          throw new HttpError(400, "Alarm ID gerekli.");
        }
        if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
          throw new HttpError(400, "enabled alanı boolean olmalıdır.");
        }
        const result = await toggleAlarm(id, body.enabled);
        if (!result.ok) {
          throw new HttpError(result.status || 404, result.error);
        }
        sendJson(res, 200, { ok: true, alarm: result.alarm, alarms: result.alarms });
      },
      DELETE: async (_req, res, reqUrl) => {
        const id = reqUrl.searchParams.get("id");
        const result = await deleteAlarm(id);
        if (!result.ok) {
          throw new HttpError(result.status || 400, result.error);
        }
        sendJson(res, 200, { ok: true, alarms: result.alarms });
      },
    },
    "/api/run": {
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        const action = typeof body.action === "string" ? body.action.trim() : "";
        if (!action) {
          throw new HttpError(400, "Aksiyon adı gerekli.", { message: "Aksiyon adı gerekli." });
        }
        if (!VALID_RUN_ACTIONS.has(action)) {
          throw new HttpError(400, "Desteklenmeyen aksiyon.", { message: "Desteklenmeyen aksiyon." });
        }
        sendJson(res, 200, await executeAction(action, body));
      },
    },
    "/api/demo/security": {
      GET: async (_req, res) => {
        requireDemo();
        const sample = "demo-" + crypto.randomBytes(8).toString("hex");
        const sealed = sealSecret(sample);
        const isSealed = typeof sealed === "string" && sealed.startsWith(DPAPI_PREFIX);
        sendJson(res, 200, {
          ok: true,
          platform: process.platform,
          dpapiAvailable: isDpapiAvailable(),
          sealed: isSealed,
          // Same rule as security.json: only a DPAPI-sealed value may reach the disk.
          persisted: isSealed ? sealed.slice(0, DPAPI_PREFIX.length + 12) + "…" : null,
        });
      },
    },
    "/api/demo/pin": {
      POST: async (req, res) => {
        requireDemo();
        const body = await readJsonBody(req);
        const pin = typeof body?.pin === "string" ? body.pin.slice(0, 32) : "";
        const result = await getDemoGuard().handleSecurityAction(req, { action: "verify", pin });
        const { token: _token, ...safeBody } = result.body || {};
        sendJson(res, result.status, safeBody, result.headers || {});
      },
    },
    "/api/demo/injection-check": {
      POST: async (req, res) => {
        requireDemo();
        const body = await readJsonBody(req);
        const text = typeof body?.text === "string" ? body.text.slice(0, 2000) : "";
        const source = body?.source === "user" ? "user" : taint.UNTRUSTED_SOURCES.includes(body?.source) ? body.source : "web";
        const scan = neonOrchestrator.detectPromptInjection(text);
        const tainted = source !== "user";
        const decisions = DEMO_TAINT_TOOLS.map((tool) => ({
          tool,
          ...taint.decideToolCall({
            tool,
            tainted,
            injectionDetected: scan.detected,
            confirmed: false,
            confirmationTools: CHAT_CONFIRMATION_REQUIRED_TOOLS,
          }),
        }));
        sendJson(res, 200, { ok: true, source, detected: scan.detected, matchCount: scan.patterns.length, tainted, decisions });
      },
    },
    "/api/demo/redact": {
      POST: async (req, res) => {
        requireDemo();
        const body = await readJsonBody(req);
        const text = typeof body?.text === "string" ? body.text.slice(0, 2000) : "";
        const r = redactSecrets(text, []);
        sendJson(res, 200, { ok: true, sentToModel: r.text, count: r.count, kinds: r.kinds });
      },
    },
    "/api/demo/audit": {
      POST: async (req, res) => {
        requireDemo();
        const body = await readJsonBody(req);
        const sample = [
          { tool: "self_check", decision: "executed", reason: "read_only" },
          { tool: "set_daily_alarm", decision: "executed", reason: "trusted_source", args: { time: "09:30" } },
          { tool: "open_url", decision: "pending", reason: "untrusted_source_approval_required", args: { url: "https://kotu.example" } },
          { tool: "temp_clean", decision: "executed", reason: "human_approved" },
          { tool: "lock_screen", decision: "executed", reason: "human_approved" },
        ];
        const t0 = Date.UTC(2026, 11, 3, 9, 0, 0);
        const chain = [];
        sample.forEach((evt, i) => chain.push(buildEntry(chain[i - 1], evt, t0 + i * 60000)));
        // Simulated attacker: rewrites entry 3 so a pending call looks executed.
        // "edit" changes the fields only; "rehash" also recomputes entry 3's own hash.
        const tamper = body?.tamper === "edit" || body?.tamper === "rehash" ? body.tamper : null;
        if (tamper === "edit") chain[2] = { ...chain[2], decision: "executed", reason: "human_approved" };
        if (tamper === "rehash") {
          chain[2] = buildEntry(chain[1], { ...sample[2], decision: "executed", reason: "human_approved" }, t0 + 2 * 60000);
        }
        sendJson(res, 200, {
          ok: true,
          tampered: tamper,
          verify: verifyChain(chain),
          entries: chain.map((e) => ({
            seq: e.seq,
            tool: e.tool,
            decision: e.decision,
            prevHash: e.prevHash.slice(0, 10),
            hash: e.hash.slice(0, 10),
          })),
        });
      },
    },
    "/api/security": {
      GET: async (req, res) => {
        sendJson(res, 200, securityGuard.getStatus(req));
      },
      POST: async (req, res) => {
        const body = await readJsonBody(req);
        const result = await securityGuard.handleSecurityAction(req, body);
        sendJson(res, result.status, result.body, result.headers || {});
      },
    },
  };

  return async function handleHttp(req, res) {
    try {
      const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = reqUrl.pathname;
      const pathEntry = routes[pathname];

      if (!pathEntry) {
        sendJson(res, 404, { ok: false, error: "Not Found" });
        return;
      }

      const allowed = Object.keys(pathEntry);
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          Allow: allowed.join(", "),
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }

      const handler = pathEntry[req.method];
      if (!handler) {
        sendJson(
          res,
          405,
          { ok: false, error: "Method Not Allowed", allowed },
          { Allow: allowed.join(", ") }
        );
        return;
      }

      if (isDemoMode() && !isDemoAllowed(req.method, pathname)) {
        sendJson(res, 403, { ok: false, demo: true, error: "Demo modu: salt okunur, bu işlem kapalı." });
        return;
      }

      if (securityGuard) {
        const auth = securityGuard.authorizeRequest(req, pathname);
        if (!auth.ok) {
          sendJson(
            res,
            auth.status || 401,
            {
              ok: false,
              error: auth.error || "Yetkisiz istek.",
              ...(auth.requiresPin ? { requiresPin: true } : {}),
              ...(auth.retryAfterSec ? { retryAfterSec: auth.retryAfterSec } : {}),
            },
            auth.headers || {}
          );
          return;
        }
      }

      await handler(req, res, reqUrl);
    } catch (err) {
      if (res.headersSent || res.writableEnded || res.destroyed) {
        try {
          if (!res.destroyed) res.destroy();
        } catch {
          // ignore
        }
        return;
      }

      if (err instanceof HttpError) {
        const closeConn = Boolean(err.extra && err.extra.connectionClose);
        const payload = {
          ok: false,
          error: err.message,
          ...(err.extra && err.extra.message ? { message: err.extra.message } : {}),
        };
        sendJson(res, err.statusCode, payload, closeConn ? { Connection: "close" } : {});
        if (closeConn) {
          res.once?.("finish", () => {
            try {
              req.destroy?.();
            } catch {
              // ignore
            }
          });
        }
        return;
      }

      console.error("[TEPEGÖZ Router Error]", err && err.stack ? err.stack : err);
      sendJson(res, 500, {
        ok: false,
        error: err && err.message ? err.message : "Internal Server Error",
      });
    }
  };
}

module.exports = {
  isDemoAllowed,
  createRouter,
  readJsonBody,
  sendJson,
  sendHtml,
  buildHtmlCsp,
  BASELINE_SECURITY_HEADERS,
  HttpError,
  MAX_JSON_BODY_BYTES,
  VALID_RUN_ACTIONS,
  MAX_CHAT_ACTIONS,
  CHAT_ALLOWED_TOOLS,
  CHAT_CONFIRMATION_REQUIRED_TOOLS,
};
