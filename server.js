const fs = require("fs");
const http = require("http");
const path = require("path");

// Doğrudan `node server.js` çalıştırıldığında bile .env.bat / .env içindeki API anahtarlarını ve ARGUS_PORT değerini yükle
(function loadLocalEnvFiles() {
  for (const name of [".env.bat", ".env"]) {
    const p = path.join(__dirname, name);
    if (!fs.existsSync(p)) continue;
    try {
      const lines = fs.readFileSync(p, "utf8").split(/\r?\n/);
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith("#") || line.startsWith("::") || /^rem\s/i.test(line)) continue;
        const cleaned = line.replace(/^set\s+/i, "").replace(/^export\s+/i, "").replace(/^"+|"+$/g, "");
        const eq = cleaned.indexOf("=");
        if (eq <= 0) continue;
        const key = cleaned.slice(0, eq).trim().replace(/^"+|"+$/g, "");
        const val = cleaned.slice(eq + 1).trim().replace(/^"+|"+$/g, "");
        if (key && !process.env[key]) {
          process.env[key] = val;
        }
      }
    } catch {
      // ignore env file read errors
    }
  }
})();

const defaultEventBus = require("./src/core/event-bus");
const defaultStorage = require("./src/core/storage");
const defaultSystemMonitor = require("./src/services/system-monitor");
const defaultSpeechQueue = require("./src/services/speech-queue");
const defaultAutomation = require("./src/services/automation");
const { createAiBrain } = require("./src/ai/brain");
const agentReachKb = require("./src/ai/agent-reach-kb");
const neonOrchestrator = require("./src/ai/neon-orchestrator");
const { createNotesService } = require("./src/services/notes-service");
const { createStaticCache } = require("./src/api/static-cache");
const { createSecurityGuard } = require("./src/api/security");
const { createRouter } = require("./src/api/router");
const { createTraderService } = require("./src/services/trader-service");
const { createOrderFlowObserver } = require("./src/services/order-flow-observer");
const { createAgentOps } = require("./src/services/agent-ops");
const { createSwarmAutopilot } = require("./src/services/swarm-autopilot");

const DEFAULT_PLUGINS = [
  {
    id: "plug_kripto_radar",
    name: "Piyasa & Haber Hızlı Bakış",
    icon: "📈",
    urls: ["https://www.coingecko.com", "https://polymarket.com"],
    apps: [],
    speakText: "Piyasa ekranlari aciliyor dostum.",
    createdBy: "TEPEGÖZ Oto-Kurulum",
  },
  {
    id: "plug_chill",
    name: "Kafa Dağıtma Modu",
    icon: "🎧",
    urls: ["https://www.youtube.com/results?search_query=turkce+chill+mix"],
    apps: [],
    speakText: "Muzik aciliyor, arkana yaslan.",
    createdBy: "TEPEGÖZ Oto-Kurulum",
  },
];

const DEFAULT_ALARMS = [
  { id: "auto_morning_0900", label: "Sabah Brifingi & Güne Başla", type: "daily", time: "09:00", triggerAtIso: null, oneShot: false, autoAction: "morning", customUrl: "", enabled: true, lastTriggeredAt: null },
  { id: "auto_noon_1230", label: "Öğle Molası & Su Hatırlatıcısı", type: "daily", time: "12:30", triggerAtIso: null, oneShot: false, autoAction: "none", customUrl: "", enabled: true, lastTriggeredAt: null },
  { id: "auto_focus_1500", label: "Öğleden Sonra Odak Modu", type: "daily", time: "15:00", triggerAtIso: null, oneShot: false, autoAction: "focus", customUrl: "", enabled: true, lastTriggeredAt: null },
  { id: "auto_night_2200", label: "Gün Sonu Otomatik Temp Temizliği", type: "daily", time: "22:00", triggerAtIso: null, oneShot: false, autoAction: "temp_clean", customUrl: "", enabled: true, lastTriggeredAt: null },
];

function cloneDefaults(arr) {
  return arr.map((item) => ({ ...item, ...(Array.isArray(item.urls) ? { urls: [...item.urls] } : {}), ...(Array.isArray(item.apps) ? { apps: [...item.apps] } : {}) }));
}

function resolveBindHost(options = {}, env = process.env) {
  if (typeof options.host === "string" && options.host.trim()) {
    return options.host.trim();
  }
  if (typeof env.ARGUS_HOST === "string" && env.ARGUS_HOST.trim()) {
    return env.ARGUS_HOST.trim();
  }
  if (env.ARGUS_LAN === "1") {
    return "0.0.0.0";
  }
  return "127.0.0.1";
}

function createApp(options = {}) {
  const baseDir = path.resolve(options.baseDir || __dirname);
  const dataDir = path.resolve(options.dataDir || process.env.ARGUS_DATA_DIR || baseDir);
  const indexFile = path.resolve(options.indexFile || path.join(baseDir, "index.html"));
  const batPath = path.resolve(options.batPath || path.join(baseDir, "Baslat-Jarvis.bat"));
  const lockPath = path.resolve(
    options.lockPath || options.lockFile || process.env.ARGUS_LOCK_FILE || path.join(dataDir, ".argus.lock")
  );
  const host = resolveBindHost(options, process.env);
  const initialPort =
    options.port !== undefined
      ? Number(options.port)
      : Number(process.env.PORT || process.env.ARGUS_PORT || 4545);

  const eventBus = options.eventBus || defaultEventBus;
  const storage = options.storage || defaultStorage;
  const systemMonitor = options.systemMonitor || defaultSystemMonitor;
  const speechQueue = options.speechQueue || defaultSpeechQueue;
  const automation = options.automation || defaultAutomation;

  const isWindows = process.platform === "win32";
  const enableAutoStart =
    options.enableAutoStart !== undefined
      ? Boolean(options.enableAutoStart)
      : isWindows && process.env.ARGUS_NO_AUTOSTART !== "1";
  const enableBackgroundTimers =
    options.enableBackgroundTimers !== undefined ? Boolean(options.enableBackgroundTimers) : true;
  // ARGUS_AUTOPILOT=0 disables autonomous 30-min guard (RAM-triggered temp cleanup) and proactive nudges.
  const autopilotEnabled =
    options.enableAutopilot !== undefined
      ? Boolean(options.enableAutopilot)
      : process.env.ARGUS_AUTOPILOT !== "0";
  const enableDesktopShortcut =
    options.enableDesktopShortcut !== undefined
      ? Boolean(options.enableDesktopShortcut)
      : options.ensureShortcut !== undefined
      ? Boolean(options.ensureShortcut)
      : isWindows && process.env.ARGUS_DISABLE_SHORTCUT !== "1";
  const enableInstanceLock =
    options.enableInstanceLock !== undefined
      ? Boolean(options.enableInstanceLock)
      : options.useLock !== undefined
      ? Boolean(options.useLock)
      : true;

  const ALARMS_FILE = path.join(dataDir, "alarms.json");
  const AUTOPILOT_LOG_FILE = path.join(dataDir, "autopilot-log.json");
  const PLUGINS_FILE = path.join(dataDir, "plugins.json");
  const NOTES_FILE = path.join(dataDir, "notes.json");
  const SECURITY_FILE = path.join(dataDir, "security.json");

  let activePort = initialPort;
  let initialized = false;
  let started = false;
  let closed = false;
  let lockAcquired = false;
  const timers = [];
  const recentlyTriggered = new Map();

  let autopilotLog = [];
  let plugins = [];
  let alarms = [];
  let proactiveAlerts = [];
  let lastProactiveAt = 0;
  let brainRef = null;
  let notesService = null;
  let traderService = null;
  let orderFlowObserver = null;
  let securityGuard = null;
  let staticCache = null;
  let requestHandler = null;

  function addAutopilotLog(title, detail) {
    const entry = {
      id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      time: new Date().toLocaleTimeString("tr-TR"),
      iso: new Date().toISOString(),
      title,
      detail,
    };
    autopilotLog.unshift(entry);
    autopilotLog = autopilotLog.slice(0, 30);
    storage.writeJsonQueued(AUTOPILOT_LOG_FILE, autopilotLog).catch((err) => {
      console.error("[TEPEGÖZ] autopilot-log write failed:", err.message);
    });
    eventBus.broadcast("autopilot_log", { entry, logs: autopilotLog.slice(0, 6) });
  }

  async function createAlarmRecord({
    type = "daily",
    time = "08:00",
    minutes = 0,
    label = "Otomatik Hatırlatıcı",
    autoAction = "none",
    customUrl = "",
    oneShot = false,
  }) {
    const id = `alm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const isCountdown = type === "countdown" && Number(minutes) > 0;
    const triggerAt = isCountdown ? new Date(Date.now() + Number(minutes) * 60000) : null;
    const record = {
      id,
      label: String(label || "Otomatik Hatırlatıcı").slice(0, 60),
      type: isCountdown ? "countdown" : "daily",
      time: triggerAt
        ? `${String(triggerAt.getHours()).padStart(2, "0")}:${String(triggerAt.getMinutes()).padStart(2, "0")}`
        : String(time),
      triggerAtIso: triggerAt ? triggerAt.toISOString() : null,
      oneShot: isCountdown ? true : Boolean(oneShot),
      autoAction: String(autoAction || "none"),
      customUrl: String(customUrl || ""),
      enabled: true,
      lastTriggeredAt: null,
    };
    alarms.unshift(record);
    await storage.writeJsonQueued(ALARMS_FILE, alarms);
    addAutopilotLog("Yeni Alarm Kuruldu", `${record.time} — ${record.label}`);
    eventBus.broadcast("alarms_updated", { alarms: [...alarms] });
    return record;
  }

  async function toggleAlarm(id, explicitEnabled) {
    const cleanId = String(id ?? "").trim();
    if (!cleanId) return { ok: false, status: 400, error: "Alarm ID gerekli." };
    const target = alarms.find((a) => a.id === cleanId);
    if (!target) return { ok: false, status: 404, error: "Alarm bulunamadı." };
    target.enabled = typeof explicitEnabled === "boolean" ? explicitEnabled : !target.enabled;
    await storage.writeJsonQueued(ALARMS_FILE, alarms);
    eventBus.broadcast("alarms_updated", { alarms: [...alarms] });
    return { ok: true, alarm: target, alarms: [...alarms] };
  }

  async function deleteAlarm(id) {
    const cleanId = String(id ?? "").trim();
    if (!cleanId) return { ok: false, status: 400, error: "Alarm ID gerekli." };
    const prevLen = alarms.length;
    alarms = alarms.filter((a) => a.id !== cleanId);
    if (alarms.length === prevLen) return { ok: false, status: 404, error: "Alarm bulunamadı." };
    await storage.writeJsonQueued(ALARMS_FILE, alarms);
    eventBus.broadcast("alarms_updated", { alarms: [...alarms] });
    return { ok: true, alarms: [...alarms] };
  }

  async function createCustomSkill(
    { name, icon = "⚡", urls = [], apps = [], speakText = "" },
    createdBy = "TEPEGÖZ AI"
  ) {
    const safeUrls = (Array.isArray(urls) ? urls : [])
      .filter((u) => typeof u === "string" && /^https?:\/\//i.test(u.trim()))
      .map((u) => u.trim());
    const validApps = new Set(["calc", "notepad", "explorer", "taskmgr", "settings"]);
    const safeApps = (Array.isArray(apps) ? apps : []).filter((a) => validApps.has(a));

    const cleanName = String(name || "Özel Rutin").trim().slice(0, 45) || "Özel Rutin";
    const plugin = {
      id: `plug_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      name: cleanName,
      icon: String(icon || "⚡").slice(0, 4),
      urls: safeUrls,
      apps: safeApps,
      speakText: String(speakText || `${cleanName} başlatılıyor.`).slice(0, 120),
      createdBy,
    };
    plugins.unshift(plugin);
    await storage.writeJsonQueued(PLUGINS_FILE, plugins);
    addAutopilotLog("Yeni Yetenek Eklendi", `"${plugin.icon} ${plugin.name}" butonu otomatik oluşturuldu.`);
    eventBus.broadcast("plugins_updated", { plugins: [...plugins] });
    return plugin;
  }

  async function deletePlugin(id) {
    const cleanId = String(id ?? "").trim();
    if (!cleanId) return { ok: false, status: 400, error: "Modül ID gerekli." };
    const prevLen = plugins.length;
    plugins = plugins.filter((p) => p.id !== cleanId);
    if (plugins.length === prevLen) return { ok: false, status: 404, error: "Modül bulunamadı." };
    await storage.writeJsonQueued(PLUGINS_FILE, plugins);
    eventBus.broadcast("plugins_updated", { plugins: [...plugins] });
    return { ok: true, plugins: [...plugins] };
  }

  function runPluginById(id) {
    const plug = plugins.find((p) => p.id === id);
    if (!plug) return { ok: false, status: 404, message: "Modül bulunamadı." };
    for (const url of plug.urls || []) automation.openUrlInBrowser(url);
    for (const app of plug.apps || []) automation.runWindowsApp(app);
    if (plug.speakText) speechQueue.enqueueSpeech(plug.speakText);
    addAutopilotLog("Özel Mod Çalıştı", `${plug.icon} ${plug.name}`);
    return { ok: true, message: `${plug.icon} ${plug.name} başlatıldı!` };
  }

  function executeCodeword(rawCode) {
    const code = String(rawCode || "").trim().toLocaleUpperCase("tr-TR");
    if (code === "GECE") {
      automation.cleanTempFiles(addAutopilotLog);
      automation.openUrlInBrowser("https://www.youtube.com/results?search_query=night+lofi+chill+beats");
      createAlarmRecord({ type: "countdown", minutes: 45, label: "GECE Modu Uyku Hatırlatıcı" }).then(
        (alm) => {
          addAutopilotLog("Şifre Tetiklendi: GECE", `Temp temizlendi, gece müziği açıldı, ${alm.time} alarmı kuruldu.`);
        }
      ).catch(() => {});
      return {
        ok: true,
        code,
        reply: "GECE modu ateşlendi! Temp temizlendi, gece müziği açıldı, 45 dk sonraya alarm kuruldu. ÇOK DÜŞÜNME, akışa bırak!",
      };
    }
    if (code === "BASKIN") {
      automation.cleanTempFiles(addAutopilotLog);
      executeAction("focus");
      automation.runWindowsApp("calc");
      automation.runWindowsApp("explorer");
      addAutopilotLog("Şifre Tetiklendi: BASKIN", "Odak modu + Hesap Makinesi + Dosyalar + Temp temizliği aynı anda açıldı.");
      return {
        ok: true,
        code,
        reply: "BASKIN modu TAM GAZ! Odak ekranı, Not Defteri, Hesap Makinesi, Dosyalar ve Temp temizliği aynı anda çalıştı. DEVAM!",
      };
    }
    if (code === "TEMİZLİK" || code === "TEMIZLIK") {
      const t = automation.cleanTempFiles(addAutopilotLog);
      const d = automation.organizeDownloads(addAutopilotLog);
      addAutopilotLog("Şifre Tetiklendi: TEMİZLİK", `${t.deleted} temp silindi, ${d.movedCount} dosya klasörlendi.`);
      return {
        ok: true,
        code: "TEMİZLİK",
        reply: `TEMİZLİK tamam! ${t.deleted} gereksiz temp silindi (${t.freedMb} MB), İndirilenler'deki ${d.movedCount} dosya klasörlendi. Pırıl pırıl oldu!`,
      };
    }
    if (code === "KAÇIŞ" || code === "KACIS") {
      automation.lockWorkstation();
      addAutopilotLog("Şifre Tetiklendi: KAÇIŞ", "Windows oturumu kilitlendi.");
      return { ok: true, code: "KAÇIŞ", reply: "KAÇIŞ protokolü devrede! Ekran kilitlendi, kimse dokunamaz." };
    }
    return null;
  }

  async function executeAction(action, payload = {}) {
    switch (action) {
      case "morning": {
        automation.openUrlInBrowser("https://www.google.com/search?q=hava+durumu");
        automation.openUrlInBrowser("https://news.google.com/?hl=tr&gl=TR&ceid=TR:tr");
        automation.openUrlInBrowser("https://www.youtube.com");
        addAutopilotLog("Sabah Rutini Çalıştı", "Hava durumu, haberler ve YouTube otomatik açıldı.");
        return { ok: true, message: "Sabah rutini açıldı." };
      }
      case "focus": {
        automation.runWindowsApp("notepad");
        automation.openUrlInBrowser("https://www.youtube.com/results?search_query=lofi+hip+hop+beats+to+study");
        addAutopilotLog("Odak Modu Çalıştı", "Not Defteri ve odak müziği otomatik açıldı.");
        return { ok: true, message: "Odak modu başlatıldı." };
      }
      case "youtube_music": {
        automation.openUrlInBrowser("https://music.youtube.com");
        addAutopilotLog("Müzik Açıldı", "YouTube Music başlatıldı.");
        return { ok: true, message: "YouTube Music açıldı." };
      }
      case "open_url": {
        const ok = automation.openUrlInBrowser(payload.url);
        return { ok, message: ok ? `${payload.url} açıldı.` : "Geçersiz URL." };
      }
      case "open_app": {
        const ok = automation.runWindowsApp(payload.app);
        return { ok, message: ok ? `${payload.app} açıldı.` : "Bilinmeyen uygulama." };
      }
      case "speak": {
        speechQueue.enqueueSpeech(payload.text || "Tepegöz tam otomasyon aktif.");
        return { ok: true, message: "Ses kuyruğuna eklendi." };
      }
      case "temp_clean":
        return automation.cleanTempFiles(addAutopilotLog);
      case "organize_downloads":
        return automation.organizeDownloads(addAutopilotLog);
      case "lock_screen":
        automation.lockWorkstation();
        addAutopilotLog("Ekran Kilitlendi", "Windows oturumu kilitlendi.");
        return { ok: true, message: "Ekran kilitleniyor." };
      case "set_countdown_alarm": {
        const mins = Math.max(1, Math.min(720, Number(payload.minutes || 10)));
        const alm = await createAlarmRecord({
          type: "countdown",
          minutes: mins,
          label: payload.label || `${mins} Dk Hatırlatıcı`,
          autoAction: payload.autoAction || "none",
        });
        return { ok: true, message: `${mins} dk sonraya (${alm.time}) alarm kuruldu.` };
      }
      case "set_daily_alarm": {
        const alm = await createAlarmRecord({
          type: "daily",
          time: payload.time || "09:00",
          label: payload.label || `Saat ${payload.time || "09:00"} Alarmı`,
          autoAction: payload.autoAction || "none",
        });
        return { ok: true, message: `Saat ${alm.time} için günlük alarm kuruldu.` };
      }
      case "create_custom_skill": {
        const created = await createCustomSkill(payload, "TEPEGÖZ Kendi Ekledi");
        return { ok: true, message: `"${created.icon} ${created.name}" butonu eklendi!`, plugin: created };
      }
      case "self_check": {
        storage.writeJsonAtomic(ALARMS_FILE, alarms);
        storage.writeJsonAtomic(PLUGINS_FILE, plugins);
        notesService.persistNotesSync();
        if (brainRef) brainRef.saveTwinProfile();
        const notesCount = notesService.listNotes().length;
        addAutopilotLog(
          "Mikro-Çekirdek Öz-Kontrol",
          `${alarms.length} alarm, ${plugins.length} modül, ${notesCount} not doğrulandı.`
        );
        return {
          ok: true,
          message: `Öz-kontrol tamam: ${alarms.length} alarm, ${plugins.length} modül, ${notesCount} not sağlıklı.`,
        };
      }
      case "remember_fact": {
        const fact = String(payload.fact || "").trim().slice(0, 120);
        if (!fact || !brainRef) return { ok: false, message: "Boş bilgi." };
        const twin = brainRef.getTwinProfile();
        if (!Array.isArray(twin.personalFacts)) twin.personalFacts = [];
        if (!twin.personalFacts.includes(fact)) {
          twin.personalFacts.unshift(fact);
          twin.personalFacts = twin.personalFacts.slice(0, 20);
          brainRef.saveTwinProfile();
        }
        addAutopilotLog("Kişisel Hafızaya Yazıldı", fact);
        return { ok: true, message: `Hafıza kasasına kaydedildi: "${fact}"` };
      }
      case "trigger_codeword":
        return executeCodeword(payload.code) || { ok: false, message: "Bilinmeyen kod." };
      case "ram_boost":
        return await systemMonitor.runRamBoost(addAutopilotLog);
      case "cool_down":
        return await systemMonitor.runThermalCoolDown(addAutopilotLog);
      case "capture_clipboard":
        return await notesService.captureClipboard();
      case "save_note": {
        const n = await notesService.addNote(payload.text, "TEPEGÖZ Not");
        return n
          ? { ok: true, message: `Not kasasına kaydedildi: "${n.text}"`, note: n }
          : { ok: false, message: "Boş not." };
      }
      case "trader_status": return { ok: true, message: traderService ? traderService.getFormattedReport() : "Hazir degil.", sampleData: traderService ? traderService.isPaperMode() : true };
      case "trader_buy": return traderService ? await traderService.manualBuy(payload.symbol, payload.amount) : { ok: false, message: "Kapali." };
      case "trader_sell": return traderService ? await traderService.manualSell(payload.symbol) : { ok: false, message: "Kapali." };
      case "trader_toggle": return traderService ? traderService.setAutoTrade(payload.enabled) : { ok: false, message: "Kapali." };
      case "trader_add_coin": return traderService ? await traderService.addSymbol(payload.symbol) : { ok: false, message: "Kapali." };
      case "trader_reset_paper": return traderService ? traderService.resetPaperAccount(payload.startingCashTry) : { ok: false, message: "Kapali." };
      case "trader_set_strategy": return traderService ? traderService.setStrategyMode(payload.strategyMode || payload.mode, payload) : { ok: false, message: "Kapali." };
      case "trader_backtest": return traderService ? await traderService.backtestSymbol(payload.symbol, payload) : { ok: false, message: "Kapali." };
      case "trader_opportunities": return traderService ? traderService.rankOpportunities(payload) : { ok: false, message: "Kapali." };
      case "trader_portfolio_backtest": return traderService ? await traderService.runPortfolioBacktest(payload) : { ok: false, message: "Kapali." };
      case "trader_tournament": return traderService ? await traderService.runTournament(payload) : { ok: false, message: "Kapali." };
      case "trader_optimize": return traderService ? await traderService.optimizeParameters(payload) : { ok: false, message: "Kapali." };
      case "trader_walk_forward": return traderService ? await traderService.runWalkForward(payload) : { ok: false, message: "Kapali." };
      case "trader_monte_carlo": return traderService ? await traderService.runMonteCarlo(payload) : { ok: false, message: "Kapali." };
      case "trader_orderflow": return orderFlowObserver ? await orderFlowObserver.observe(payload.symbol || "BTCUSDT") : { ok: false, message: "Kapali." };
      case "trader_watchdog": return traderService ? await traderService.runWatchdog(payload) : { ok: false, message: "Kapali." };
      case "swarm_tick": return swarmAutopilot ? await swarmAutopilot.runSwarmTick(payload) : { ok: false, message: "Swarm hazir degil." };
      case "swarm_status": return swarmAutopilot ? swarmAutopilot.getSwarmStatus() : { ok: false, message: "Swarm hazir degil." };
      case "ops_run_command": return agentOps ? await agentOps.runSafeCommand(payload.command || payload.cmd) : { ok: false, message: "Agent ops hazir degil." };
      case "ops_check_url": return agentOps ? await agentOps.checkEndpointHealth(payload.url) : { ok: false, message: "Agent ops hazir degil." };
      case "agent_reach_read": {
        const argObj = payload && typeof payload.args === "object" && payload.args ? payload.args : payload || {};
        const target = String(argObj.target || argObj.url || "").trim();
        const channel = String(argObj.channel || "auto").trim() || "auto";
        const envelope = await agentReachKb.runReachAction(channel, "read", { target });
        return {
          ok: envelope.ok,
          message: agentReachKb.formatReachFallbackReply(envelope),
          data: envelope,
        };
      }
      case "agent_reach_search": {
        const argObj = payload && typeof payload.args === "object" && payload.args ? payload.args : payload || {};
        const query = String(argObj.query || argObj.q || "").trim();
        const channel = String(argObj.channel || "web").trim() || "web";
        const limit = Number(argObj.limit || 5);
        const envelope = await agentReachKb.runReachAction(channel, "search", { query, limit });
        return {
          ok: envelope.ok,
          message: agentReachKb.formatReachFallbackReply(envelope),
          data: envelope,
        };
      }
      case "run_weekly_report": {
        const argObj = payload && typeof payload.args === "object" && payload.args ? payload.args : payload || {};
        const tel = systemMonitor.getSystemTelemetry(activePort);
        const notesList = notesService ? notesService.listNotes() : [];
        const activeAlarmsList = alarms.filter((a) => a.enabled);
        const traderSt = traderService ? traderService.getStatus() : { paperMode: true, wallet: { TRY: 0 } };
        const rawCashTry = traderSt?.wallet?.TRY ?? traderSt?.wallet?.cashTry ?? 0;
        const cashVal = String(Math.round(Number.isFinite(Number(rawCashTry)) ? Number(rawCashTry) : 0));
        const orchestration = await neonOrchestrator.runNeonOrchestration({
          workOrder: {
            job: String(argObj.job || "weekly report").trim(),
            inputs: [
              { id: "notes.json", source: "notes.json", content: `${notesList.length} kayıtlı not` },
              { id: "alarms.json", source: "alarms.json", content: `${activeAlarmsList.length} aktif alarm` },
              { id: "trader.json", source: "trader.json", content: `Kasa: ${cashVal} TL` },
              { id: "telemetry.json", source: "telemetry.json", content: `RAM %${tel.ramUsedPct}` },
            ],
            output: "one page report, plus a follow up list",
            doneWhen: "every number traces back to an input file",
            never: ["send email", "edit the sheet", "guess a missing number"],
          },
          slices: [
            {
              id: "slice_notes",
              step: "sort",
              files: ["notes.json"],
              tools: ["osint_search"],
              mockResult: `Not kasasında ${notesList.length} kayıt doğrulandı.`,
              traces: [{ value: String(notesList.length), source: "notes.json", metric: "notes_count" }],
            },
            {
              id: "slice_alarms",
              step: "extract",
              files: ["alarms.json"],
              tools: ["phone_status"],
              mockResult: `Zamanlayıcıda ${activeAlarmsList.length} aktif alarm doğrulandı.`,
              traces: [{ value: String(activeAlarmsList.length), source: "alarms.json", metric: "active_alarms" }],
            },
            {
              id: "slice_trader",
              step: "extract",
              files: ["trader.json"],
              tools: ["trader_status"],
              mockResult: `Trader kasasında ${cashVal} TL nakit bakiye doğrulandı.`,
              traces: [{ value: cashVal, source: "trader.json", metric: "trader_cash_try" }],
            },
            {
              id: "slice_telemetry",
              step: "extract",
              files: ["telemetry.json"],
              tools: ["ops_check_url"],
              mockResult: `Sistem belleği %${tel.ramUsedPct} kullanım oranında.`,
              traces: [{ value: String(tel.ramUsedPct), source: "telemetry.json", metric: "ram_used_pct" }],
            },
          ],
          humanApproved: argObj.humanApproved === true,
        });
        return {
          ok: orchestration.ok,
          message: orchestration.ok
            ? `Neon/Hydrogen Raporu Hazır (${orchestration.traceability.tracedCount} sayı doğrulandı):\n${orchestration.report}`
            : orchestration.error,
          data: orchestration,
        };
      }
      case "status_voice_report": {
        const tel = systemMonitor.getSystemTelemetry(activePort);
        const activeAlarmsCount = alarms.filter((a) => a.enabled).length;
        return {
          ok: true,
          message: `RAM %${tel.ramUsedPct} (Boş: ${tel.freeMemGb} GB), ${activeAlarmsCount} aktif alarm, ${plugins.length} özel modül var.`,
        };
      }
      case "goliath_adrenaline_test": {
        const { ERQuantumPlasmaModel } = require("./src/goliath/er_quantum_plasma_model");
        const argObj = payload && typeof payload.args === "object" && payload.args ? payload.args : payload || {};
        const m = new ERQuantumPlasmaModel({
          cube_L: Number(argObj.cube_L || 3.0),
          magnetic_B: Number(argObj.magnetic_B || 1.0),
          gravity_G: Number(argObj.gravity_G || 1.0),
        });
        const adr = m.runAdrenalineTest({ seeds: Number(argObj.seeds || 20) });
        const cryptoBt = m.runCryptoAdrenalineBacktest({ startCash: 10000, bars: 120 });
        const liveG11 = traderService && typeof traderService.getStatus === "function" ? traderService.getStatus().goliath11D : null;
        const msg =
          `⚡ 11B ADRENALİN + FİBONACCİ KALKANI (${adr.seeds} seed): Refleks ${adr.reflex.extracted.mean.toFixed(1)} vs Pasif ${adr.passive.extracted.mean.toFixed(1)} (${adr.ratioExtracted.toFixed(2)}x) | ` +
          `Sağkalım %${(adr.passive.survival.mean * 100).toFixed(1)} -> %${(adr.reflex.survival.mean * 100).toFixed(1)} | ` +
          `10.000 TL Kripto Flash-Crash Testi: Kalkanlı Bot ${cryptoBt.adrenalineBot.finalEquity} TL (DD %${cryptoBt.adrenalineBot.maxDrawdownPct}) vs Standart ${cryptoBt.standardBot.finalEquity} TL (DD %${cryptoBt.standardBot.maxDrawdownPct}) | ` +
          `Canlı Kalkan: ${liveG11 ? `${liveG11.shieldMode} (Kasa Kilidi %${(liveG11.vaultLockRatio * 100).toFixed(1)}, Nesil #${liveG11.generation}, Asal p=${liveG11.adaptiveGenes?.primeRungValue || 31})` : "AKTİF"}`;
        addAutopilotLog("11B Adrenalin Testi", msg);
        return { ok: true, message: msg, data: { adrenaline: adr, cryptoBacktest: cryptoBt, liveShield: liveG11 } };
      }
      case "goliath_11d_status": {
        const { ERQuantumPlasmaModel, decodePrimeDnaHelix, isFibonacciLucasPrimeBig } = require("./src/goliath/er_quantum_plasma_model");
        const m = new ERQuantumPlasmaModel({ cube_L: 3.0, magnetic_B: 1.0, gravity_G: 1.0 });
        const res = m.runEnsemble(10);
        const dna = decodePrimeDnaHelix(res.maxExactPrime);
        const fibOk = isFibonacciLucasPrimeBig(BigInt(res.maxExactPrime));
        const liveG11 = traderService && typeof traderService.getStatus === "function" ? traderService.getStatus().goliath11D : null;
        const msg =
          `🧬 11B ER-QPM CANLI DURUM: Yeşil Kuantum Kalp L=${res.cube.L}nm (${res.cube.wavelengthNm}nm, ΔE=${res.cube.energyEv}eV) | ` +
          `28 Asal-DNA Sarmalı (p=2..107, ${dna.twinPrimePairs} ikiz asal, Fibonacci-Lucas: ${fibOk ? "DOĞRULANDI ✓" : "✗"}) | ` +
          `Canlı Trader Kalkanı: ${liveG11 ? `${liveG11.shieldMode} | Kasa Kilidi: %${(liveG11.vaultLockRatio * 100).toFixed(1)} (1/φ) | Nabız: ${liveG11.bpm} BPM | Adaptif Nesil #${liveG11.generation} (TPx${liveG11.adaptiveGenes?.tpMult}, SLx${liveG11.adaptiveGenes?.slMult}, p=${liveG11.adaptiveGenes?.primeRungValue})` : "AKTİF"}`;
        addAutopilotLog("11B Kuantum DNA Raporu", msg);
        return { ok: true, message: msg, data: { model: res, dna, fibonacciLucasVerified: fibOk, liveShield: liveG11 } };
      }
      default:
        return { ok: false, message: "Desteklenmeyen aksiyon." };
    }
  }

  async function handleNaturalCommand(rawText) {
    const text = String(rawText || "").trim();
    const lower = text.toLocaleLowerCase("tr-TR");
    if (!lower) return { ok: false, message: "Boş komut." };

    if (lower.includes("adrenalin") || lower.includes("savaş") || lower.includes("savas") || lower.includes("flash") || lower.includes("şok") || lower.includes("sok")) {
      return executeAction("goliath_adrenaline_test", {});
    }
    if (
      lower.includes("goliath") ||
      lower.includes("11b") ||
      lower.includes("dna") ||
      lower.includes("solucan") ||
      lower.includes("kuantum") ||
      lower.includes("fibonacci") ||
      lower.includes("kalkan") ||
      lower.includes("asal") ||
      lower.includes("nesil") ||
      lower.includes("evrim")
    ) {
      return executeAction("goliath_11d_status", {});
    }

    const minMatch = lower.match(/(\d+)\s*(dk|dakika)/);
    if (minMatch && (lower.includes("alarm") || lower.includes("hatır") || lower.includes("kur") || lower.includes("sonra"))) {
      const mins = Math.max(1, Math.min(720, Number(minMatch[1])));
      const alm = await createAlarmRecord({ type: "countdown", minutes: mins, label: `Komut (${mins} dk)` });
      return { ok: true, message: `⏱️ ${mins} dk sonraya (${alm.time}) alarm kurdum!` };
    }

    const timeMatch = lower.match(/\b(\d{1,2})[:.](\d{2})\b/);
    if (timeMatch && (lower.includes("alarm") || lower.includes("kur") || lower.includes("saat"))) {
      const hh = String(Math.min(23, Number(timeMatch[1]))).padStart(2, "0");
      const mm = String(Math.min(59, Number(timeMatch[2]))).padStart(2, "0");
      const alm = await createAlarmRecord({ type: "daily", time: `${hh}:${mm}`, label: `Komut Alarmı (${hh}:${mm})` });
      return { ok: true, message: `⏰ ${alm.time} alarmı hazır!` };
    }

    const symbolMatch = text.toUpperCase().match(/\b([A-Z0-9]{2,10}(?:TRY|USDT))\b/);
    const symbol = symbolMatch ? symbolMatch[1] : undefined;

    if (lower.includes("swarm") || lower.includes("sürü") || lower.includes("suru")) {
      return executeAction("swarm_tick", symbol ? { symbol } : {});
    }
    if (
      lower.includes("walk-forward") ||
      lower.includes("walk forward") ||
      lower.includes("walk_forward") ||
      lower.includes("wf doğrulama") ||
      lower.includes("wf analiz")
    ) {
      return executeAction("trader_walk_forward", symbol ? { symbol } : {});
    }
    if (lower.includes("turnuva") || lower.includes("tournament") || lower.includes("strateji yarış")) {
      return executeAction("trader_tournament", symbol ? { symbol } : {});
    }
    if (lower.includes("optimize") || lower.includes("optimizasyon") || lower.includes("parametre")) {
      return executeAction("trader_optimize", symbol ? { symbol } : {});
    }
    if (
      (lower.includes("portföy") || lower.includes("portfoy") || lower.includes("portfolio") || lower.includes("rotasyon")) &&
      (lower.includes("backtest") || lower.includes("simülasyon") || lower.includes("simulasyon"))
    ) {
      return executeAction("trader_portfolio_backtest", {});
    }
    if (lower.includes("backtest") || lower.includes("geriye dönük")) {
      return executeAction("trader_backtest", symbol ? { symbol } : {});
    }
    if (
      lower.includes("fırsat") ||
      lower.includes("firsat") ||
      lower.includes("opportunit") ||
      lower.includes("coin tara") ||
      lower.includes("parite tara")
    ) {
      return executeAction("trader_opportunities", {});
    }
    if (
      lower.includes("trader") ||
      lower.includes("binance") ||
      lower.includes("kasa") ||
      lower.includes("cüzdan") ||
      lower.includes("cuzdan") ||
      lower.includes("portföy") ||
      lower.includes("portfoy") ||
      lower.includes("bakiye") ||
      lower.includes("pozisyon")
    ) {
      return executeAction("trader_status");
    }
    if (
      lower.includes("haftalık rapor") ||
      lower.includes("haftalik rapor") ||
      lower.includes("weekly report") ||
      lower.includes("neon rapor")
    ) {
      return executeAction("run_weekly_report", {});
    }
    if (
      lower.includes("öz kontrol") ||
      lower.includes("öz-kontrol") ||
      lower.includes("oz kontrol") ||
      lower.includes("self check") ||
      lower.includes("self_check")
    ) {
      return executeAction("self_check");
    }
    if (lower.includes("ram boşalt") || lower.includes("ram bosalt") || lower.includes("ram boost") || lower.includes("bellek boşalt")) {
      return executeAction("ram_boost");
    }
    if (lower.includes("soğut") || lower.includes("sogut") || lower.includes("cool down") || lower.includes("termal")) {
      return executeAction("cool_down");
    }

    if (lower.includes("sabah") || lower.includes("günaydın")) return executeAction("morning");
    if (lower.includes("odak") || lower.includes("pomodoro") || lower.includes("çalış")) return executeAction("focus");
    if (lower.includes("müzik")) return executeAction("youtube_music");
    if (lower.includes("youtube")) return executeAction("open_url", { url: "https://www.youtube.com" });
    if (lower.includes("whatsapp")) return executeAction("open_url", { url: "https://web.whatsapp.com" });
    if (lower.includes("hesap")) return executeAction("open_app", { app: "calc" });
    if (lower.includes("not defter")) return executeAction("open_app", { app: "notepad" });
    if (lower.includes("dosya")) return executeAction("open_app", { app: "explorer" });
    if (lower.includes("temiz") || lower.includes("hızlan")) return automation.cleanTempFiles(addAutopilotLog);
    if (lower.includes("indirilen") || lower.includes("düzenle")) return automation.organizeDownloads(addAutopilotLog);
    if (lower.includes("kilitle")) return executeAction("lock_screen");
    if (lower.includes("durum") || lower.includes("ram")) return executeAction("status_voice_report");
    return { ok: false, message: `Komut anlaşılamadı: "${text}".` };
  }

  function getLiveContextSummary() {
    const tel = systemMonitor.getSystemTelemetry(activePort);
    const dl = automation.scanDownloads();
    const activeAlarms = alarms.filter((a) => a.enabled);
    return {
      now: new Date().toLocaleString("tr-TR"),
      hostname: tel.hostname,
      ramUsedPct: tel.ramUsedPct,
      freeGb: tel.freeMemGb,
      totalGb: tel.totalMemGb,
      activeAlarmsCount: activeAlarms.length,
      alarmsPreview: activeAlarms.slice(0, 4).map((a) => `${a.time} (${a.label})`).join(", "),
      downloadsCount: dl.totalFiles,
      downloadsMb: dl.totalMb,
      pluginsCount: plugins.length,
      traderSummary: traderService ? traderService.getPromptSummary() : "Yukleniyor...",
    };
  }

  function evaluateProactiveNudge(force = false) {
    const now = Date.now();
    if (!force && now - lastProactiveAt < 10 * 60 * 1000) return;
    lastProactiveAt = now;

    const hour = new Date().getHours();
    const tel = systemMonitor.getSystemTelemetry(activePort);
    const dl = automation.scanDownloads();

    let msg = "";
    if (tel.ramUsedPct >= 96) {
      msg = `Dostum RAM %${tel.ramUsedPct} olmuş! "Fiziksel RAM Boşalt" butonuna bas veya birkaç sekmeyi kapat, roketleyelim.`;
    } else if (dl.totalFiles >= 40) {
      msg = `Dostum İndirilenler'de ${dl.totalFiles} dosya (${dl.totalMb} MB) birikmiş — "TEMİZLİK" yaz, tek hamlede dizeyim!`;
    } else if (hour >= 0 && hour < 6) {
      msg = `Saat ${new Date().toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" })} ve PC ${tel.uptimeHrs} saattir ayakta. Yorulduysan "GECE" yaz!`;
    } else if (tel.uptimeHrs >= 15) {
      msg = `Makine ${tel.uptimeHrs} saattir kesintisiz çalışıyor, efsane tempo! Kısa bir su/mola alarmı kurayım mı?`;
    }

    if (msg) {
      proactiveAlerts.unshift({ id: `pro_${now}`, time: new Date().toLocaleTimeString("tr-TR"), message: msg });
      proactiveAlerts = proactiveAlerts.slice(0, 8);
      addAutopilotLog("TEPEGÖZ Proaktif Dürtme", msg);
      eventBus.broadcast("proactive_nudge", proactiveAlerts[0]);
    }
  }

  function runAutonomousGuard() {
    const tel = systemMonitor.getSystemTelemetry(activePort);
    if (tel.ramUsedPct >= 96) {
      addAutopilotLog(`Yüksek RAM Koruması (%${tel.ramUsedPct})`, "Bellek yoğunluğu tespit edildi; otomatik Temp temizliği çalıştırılıyor.");
      automation.cleanTempFiles(addAutopilotLog);
    }
  }

  function runAlarmTick() {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const currentHHMM = `${hh}:${mm}`;
    const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${currentHHMM}`;

    for (const [alarmId, key] of recentlyTriggered.entries()) {
      if (key !== minuteKey) recentlyTriggered.delete(alarmId);
    }

    let changed = false;
    for (const alarm of alarms) {
      if (!alarm.enabled) continue;
      let shouldTrigger = false;
      if (alarm.type === "countdown" && alarm.triggerAtIso) {
        if (Date.now() >= new Date(alarm.triggerAtIso).getTime()) shouldTrigger = true;
      } else if (alarm.time === currentHHMM) {
        if (recentlyTriggered.get(alarm.id) !== minuteKey) shouldTrigger = true;
      }

      if (shouldTrigger) {
        recentlyTriggered.set(alarm.id, minuteKey);
        alarm.lastTriggeredAt = now.toISOString();
        if (alarm.oneShot || alarm.type === "countdown") alarm.enabled = false;
        changed = true;

        addAutopilotLog("Alarm Tetiklendi", `${alarm.time} — ${alarm.label}`);
        speechQueue.enqueueSpeech(`Alarm zamani! ${alarm.label || "Hatirlatici"}`, true);
        eventBus.broadcast("alarm_triggered", { alarm });

        if (alarm.autoAction === "morning") executeAction("morning");
        else if (alarm.autoAction === "focus") executeAction("focus");
        else if (alarm.autoAction === "youtube_music") executeAction("youtube_music");
        else if (alarm.autoAction === "notepad") automation.runWindowsApp("notepad");
        else if (alarm.autoAction === "temp_clean") automation.cleanTempFiles(addAutopilotLog);
        else if (alarm.autoAction === "organize_downloads") automation.organizeDownloads(addAutopilotLog);
        else if (alarm.autoAction === "lock_screen") executeAction("lock_screen");
        else if (alarm.autoAction === "custom_url" && alarm.customUrl) automation.openUrlInBrowser(alarm.customUrl);
      }
    }
    if (changed) {
      storage.writeJsonQueued(ALARMS_FILE, alarms).catch((err) => {
        console.error("[TEPEGÖZ] alarm write failed:", err.message);
      });
    }
  }

  let agentOps = null;
  let swarmAutopilot = null;

  function initState() {
    if (initialized) return;
    initialized = true;

    const loadedLog = storage.readJson(AUTOPILOT_LOG_FILE, []);
    autopilotLog = Array.isArray(loadedLog) ? loadedLog : [];

    const loadedPlugins = storage.readJson(PLUGINS_FILE, []);
    if (!Array.isArray(loadedPlugins) || loadedPlugins.length === 0) {
      plugins = cloneDefaults(DEFAULT_PLUGINS);
      storage.writeJsonAtomic(PLUGINS_FILE, plugins);
    } else {
      plugins = loadedPlugins;
    }

    const loadedAlarms = storage.readJson(ALARMS_FILE, []);
    if (!Array.isArray(loadedAlarms) || loadedAlarms.length === 0) {
      alarms = cloneDefaults(DEFAULT_ALARMS);
      storage.writeJsonAtomic(ALARMS_FILE, alarms);
    } else {
      alarms = loadedAlarms;
    }

    notesService = createNotesService({
      notesFile: NOTES_FILE,
      storage,
      eventBus,
      automation,
      addAutopilotLog,
    });

    securityGuard = createSecurityGuard({
      securityFile: SECURITY_FILE,
      storage,
      initialConfig: options.security || {},
    });

    traderService = createTraderService({
      dataDir,
      baseDir,
      ...(options.aiConfigFile ? { aiConfigFile: options.aiConfigFile } : {}),
      storage,
      eventBus,
      speechQueue,
      addAutopilotLog,
    });
    orderFlowObserver = createOrderFlowObserver({ dataDir });
    agentOps = createAgentOps({ addAutopilotLog, eventBus });
    staticCache = createStaticCache(indexFile);

    brainRef =
      options.brain ||
      createAiBrain({
        baseDir: dataDir,
        getLiveContextSummary,
        executeCodeword,
        handleNaturalCommand,
        ...(options.aiFetchFn ? { fetchFn: options.aiFetchFn } : {}),
        ...(options.aiNowFn ? { nowFn: options.aiNowFn } : {}),
        ...(options.rateLimitCooldownMs ? { rateLimitCooldownMs: options.rateLimitCooldownMs } : {}),
      });

    swarmAutopilot =
      options.swarmAutopilot ||
      createSwarmAutopilot({
        getBrain: () => brainRef,
        traderService,
        eventBus,
        addAutopilotLog,
        intervalMs: options.swarmIntervalMs,
        autoPromoteStrategy: options.swarmAutoPromoteStrategy,
      });

    requestHandler = createRouter({
      staticCache,
      eventBus,
      storage,
      systemMonitor,
      automation,
      speechQueue,
      notesService,
      securityGuard,
      traderService,
      agentOps,
      swarmAutopilot,
      getBrain: () => brainRef,
      getActivePort: () => activePort,
      getAutopilotLog: () => autopilotLog,
      addAutopilotLog,
      getProactiveAlerts: (refresh) => {
        if (refresh) evaluateProactiveNudge(true);
        return proactiveAlerts;
      },
      getPlugins: () => plugins,
      createCustomSkill,
      deletePlugin,
      runPluginById,
      getAlarms: () => alarms,
      createAlarmRecord,
      toggleAlarm,
      deleteAlarm,
      executeCodeword,
      executeAction,
      handleNaturalCommand,
      batPath,
    });
  }

  const server = http.createServer((req, res) => {
    if (!requestHandler) {
      res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "Server not started" }));
      return;
    }
    return requestHandler(req, res);
  });

  function startTimers() {
    if (!enableBackgroundTimers || timers.length > 0) return;
    if (autopilotEnabled) evaluateProactiveNudge(true);
    const guardTimer = autopilotEnabled ? setInterval(runAutonomousGuard, 30 * 60 * 1000) : null;
    const proactiveTimer = autopilotEnabled
      ? setInterval(() => evaluateProactiveNudge(false), 30 * 60 * 1000)
      : null;
    const telemetryTimer = setInterval(() => {
      if (eventBus.getStats().activeSseClients > 0) {
        eventBus.broadcast("telemetry_tick", systemMonitor.getSystemTelemetry(activePort));
      }
    }, 15000);
    const alarmTimer = setInterval(runAlarmTick, 5000);
    // The public demo shows no trading activity.
    if (traderService && process.env.ARGUS_DEMO_MODE !== "1") traderService.start();
    // Opt-in recording for later testing; never feeds trading decisions.
    if (orderFlowObserver && process.env.ARGUS_ORDERFLOW_RECORD && process.env.NODE_ENV !== "test") {
      orderFlowObserver.startRecording(process.env.ARGUS_ORDERFLOW_RECORD.split(","), 60000);
    }
    if (swarmAutopilot && autopilotEnabled && process.env.NODE_ENV !== "test") {
      swarmAutopilot.start();
    }

    for (const t of [guardTimer, proactiveTimer, telemetryTimer, alarmTimer]) {
      if (!t) continue;
      t.unref?.();
      timers.push(t);
    }
  }

  async function start(overridePort) {
    if (started) return { port: activePort, host, server };
    const targetPort = overridePort !== undefined ? Number(overridePort) : initialPort;

    if (enableInstanceLock) {
      const lock = storage.acquireInstanceLock(lockPath, targetPort);
      if (!lock.acquired) {
        const err = new Error(
          `[TEPEGÖZ] Zaten çalışan bir örnek var (PID: ${lock.existingPid}, Port: ${lock.existingPort ?? "?"}). Çift yazma önlendi.`
        );
        err.code = "EINSTANCE_LOCKED";
        err.lock = lock;
        throw err;
      }
      lockAcquired = true;
    }

    try {
      initState();

      if (enableAutoStart && !automation.isAutoStartEnabled()) {
        automation.setAutoStart(true, batPath, addAutopilotLog);
      }

      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          const addr = server.address();
          activePort = addr && typeof addr === "object" ? addr.port : targetPort;
          if (lockAcquired && targetPort === 0) {
            storage.updateInstanceLockPort?.(lockPath, activePort);
          }
          started = true;
          startTimers();
          if (enableDesktopShortcut) {
            automation.ensureDesktopShortcut(activePort);
          }
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(targetPort, host);
      });

      return { port: activePort, host, server };
    } catch (err) {
      if (lockAcquired) {
        storage.releaseInstanceLock(lockPath);
        lockAcquired = false;
      }
      throw err;
    }
  }

  async function stop() {
    if (closed) return;
    closed = true;

    while (timers.length > 0) {
      clearInterval(timers.pop());
    }
    recentlyTriggered.clear();
    if (swarmAutopilot) swarmAutopilot.stop();
    if (traderService) traderService.stop();
    if (orderFlowObserver) orderFlowObserver.stopRecording();

    if (typeof eventBus.closeAllClients === "function") {
      eventBus.closeAllClients({ destroy: false });
    } else if (typeof eventBus.shutdown === "function") {
      eventBus.shutdown();
    }

    if (server.listening) {
      server.closeIdleConnections?.();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }

    await storage.flushWriteQueues?.();

    if (lockAcquired) {
      storage.releaseInstanceLock(lockPath);
      lockAcquired = false;
    }
    started = false;
  }

  return {
    server,
    start,
    stop,
    close: stop,
    shutdown: stop,
    getPort: () => activePort,
    getHost: () => host,
    getRouter: () => requestHandler,
    getEventBus: () => eventBus,
    getStorage: () => storage,
    getTraderService: () => traderService,
    getSwarmAutopilot: () => swarmAutopilot,
    getRecentlyTriggeredSize: () => recentlyTriggered.size,
  };
}

async function startServer(options = {}) {
  const app = createApp(options);
  await app.start(options.port);
  return app;
}

if (require.main === module) {
  process.on("uncaughtException", (err) => {
    console.error("[TEPEGÖZ Guard uncaughtException]", err.message);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("[TEPEGÖZ Guard unhandledRejection]", reason);
  });

  let activeApp = null;
  let shuttingDown = false;

  const gracefulShutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[TEPEGÖZ] ${signal} alındı, temiz kapatılıyor...`);
    const forceTimer = setTimeout(() => process.exit(1), 5000);
    forceTimer.unref?.();
    try {
      if (activeApp) {
        await activeApp.stop();
      }
      process.exit(0);
    } catch (err) {
      console.error("[TEPEGÖZ] Kapatma hatası:", err);
      process.exit(1);
    }
  };

  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("exit", () => {
    if (activeApp) {
      defaultStorage.releaseInstanceLock();
    }
  });

  startServer()
    .then((app) => {
      activeApp = app;
      const port = app.getPort();
      const boundHost = app.getHost();
      const tel = defaultSystemMonitor.getSystemTelemetry(port);
      const isLoopbackHost = boundHost === "127.0.0.1" || boundHost === "::1" || boundHost === "localhost";
      console.log(
        isLoopbackHost
          ? `ARGUS v8.0 GERCEK BINANCE OTONOM TRADER aktif (${boundHost}): http://localhost:${port} (LAN icin ARGUS_LAN=1 veya ARGUS_HOST=0.0.0.0)`
          : `TEPEGÖZ v8.0 GERCEK BINANCE OTONOM TRADER aktif (${boundHost}): http://localhost:${port} | Mobil Wi-Fi: http://${tel.lanIp}:${port}`
      );
    })
    .catch((err) => {
      if (err && err.code === "EINSTANCE_LOCKED") {
        console.log(err.message);
        process.exit(0);
      }
      console.error("[TEPEGÖZ] Başlatma hatası:", err);
      process.exit(1);
    });
}

module.exports = {
  createApp,
  createServerInstance: createApp,
  startServer,
  resolveBindHost,
};
