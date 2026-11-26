const { exec } = require("child_process");

const BLOCKED_RE = /(\bformat\b|\bdiskpart\b|\bshutdown\b|\brestart-computer\b|rd\s+\/s|rmdir\s+\/s|del\s+\/[sqf]|rm\s+-rf|remove-item.*-recurse)/i;

function createAgentOps({ addAutopilotLog, eventBus }) {
  function pushResult(title, detail) {
    if (typeof addAutopilotLog === "function") addAutopilotLog(title, detail);
    if (eventBus && typeof eventBus.broadcast === "function") {
      eventBus.broadcast("proactive_nudge", {
        id: "ops_" + Date.now(),
        time: new Date().toLocaleTimeString("tr-TR"),
        message: title + ": " + detail
      });
    }
  }

  function runSafeCommand(command) {
    const cmd = String(command || "").trim();
    if (!cmd) return Promise.resolve({ ok: false, message: "Bos komut." });
    if (BLOCKED_RE.test(cmd)) {
      return Promise.resolve({ ok: false, message: "Guvenlik kilidi: Yikici sistem komutlari engellendi." });
    }
    if (process.env.ARGUS_AGENT_OPS !== "1") {
      return Promise.resolve({
        ok: false,
        message: "Agent ops kapalı. Açmak için ARGUS_AGENT_OPS=1 ayarla.",
        sampleData: true,
      });
    }
    return new Promise((resolve) => {
      exec(cmd, { timeout: 10000, windowsHide: true, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
        const raw = (stdout || stderr || (err ? err.message : "Komut tamamlandi (cikti yok).")).toString().trim();
        const clean = raw.replace(/\s+/g, " ").slice(0, 350);
        pushResult("💻 Otonom Komut Ciktisi", clean || "Tamamlandi.");
        resolve({ ok: !err, message: clean || "Tamamlandi." });
      });
    });
  }

  async function checkEndpointHealth(rawUrl) {
    let url = String(rawUrl || "").trim();
    if (!url) return { ok: false, message: "URL gerekli." };
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;
    const t0 = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(url, { method: "GET", signal: ctrl.signal });
      const ms = Date.now() - t0;
      const msg = url + " -> HTTP " + res.status + " (" + ms + " ms)";
      pushResult("🌐 Servis Saglik Testi", msg);
      return { ok: res.ok, message: msg };
    } catch (err) {
      const msg = url + " -> ERISILEMEDI (" + err.message + ")";
      pushResult("⚠️ Servis Uyarisi", msg);
      return { ok: false, message: msg };
    } finally {
      clearTimeout(timer);
    }
  }

  return { runSafeCommand, checkEndpointHealth };
}

module.exports = { createAgentOps, BLOCKED_RE };

