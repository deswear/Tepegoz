const { execFile } = require("child_process");
const { normalizePublicHttpUrl, scrubUrlCredentials } = require("../ai/agent-reach-kb");

const BLOCKED_RE = /(\bformat\b|\bdiskpart\b|\bshutdown\b|\brestart-computer\b|rd\s+\/s|rmdir\s+\/s|del\s+\/[sqf]|rm\s+-rf|remove-item.*-recurse)/i;
const SHELL_META_RE = /[;&|`$<>()\r\n]/;

const ALLOWED_OPS_COMMANDS = Object.freeze({
  echo: { allowAnySafeArg: true },
  hostname: { maxArgs: 1 },
  whoami: { maxArgs: 1 },
  uptime: { maxArgs: 2 },
  date: { maxArgs: 2 },
  uname: { maxArgs: 2 },
  tasklist: { maxArgs: 4 },
  systeminfo: { maxArgs: 2 },
  ipconfig: { maxArgs: 2 },
  df: { maxArgs: 3 },
  free: { maxArgs: 3 },
  ping: { maxArgs: 4 },
  node: { allowedExactArgs: new Set(["-v", "--version"]) },
  npm: { allowedExactArgs: new Set(["-v", "--version"]) },
  git: { allowedFirstArgs: new Set(["status", "log", "branch", "rev-parse", "diff", "--version"]) },
});

const GIT_BRANCH_ALLOWED_ARGS = Object.freeze(
  new Set(["--show-current", "-a", "--all", "-r", "--remotes", "-l", "--list", "-v", "-vv", "--verbose"])
);

function tokenizeCommand(rawCmd) {
  const tokens = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < rawCmd.length; i++) {
    const ch = rawCmd[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (quote) return null;
  if (current) tokens.push(current);
  return tokens;
}

function parseSafeCommand(command) {
  const cmd = String(command || "").trim();
  if (!cmd) return { ok: false, error: "Bos komut." };
  if (BLOCKED_RE.test(cmd)) {
    return { ok: false, error: "Guvenlik kilidi: Yikici sistem komutlari engellendi." };
  }
  if (SHELL_META_RE.test(cmd)) {
    return { ok: false, error: "Guvenlik kilidi: Kabuk zincirleme ve yonlendirme karakterleri engellendi." };
  }
  const tokens = tokenizeCommand(cmd);
  if (!tokens || tokens.length === 0) {
    return { ok: false, error: "Gecersiz komut sozdizimi." };
  }
  const binRaw = tokens[0];
  if (binRaw.includes("/") || binRaw.includes("\\") || binRaw.includes("..")) {
    return { ok: false, error: "Guvenlik kilidi: Yalnizca izin verilen komut adlari calistirilabilir." };
  }
  const bin = binRaw.toLowerCase();
  const args = tokens.slice(1);
  const policy = ALLOWED_OPS_COMMANDS[bin];
  if (!policy) {
    return {
      ok: false,
      error: `Guvenlik kilidi: '${bin}' izin verilen salt-okunur ops komut listesinde degil.`,
    };
  }
  if (policy.maxArgs !== undefined && args.length > policy.maxArgs) {
    return { ok: false, error: `Guvenlik kilidi: '${bin}' icin cok fazla arguman.` };
  }
  if (policy.allowedExactArgs) {
    if (args.length !== 1 || !policy.allowedExactArgs.has(args[0])) {
      return { ok: false, error: `Guvenlik kilidi: '${bin}' icin yalnizca surum sorgusu izinlidir.` };
    }
  }
  if (policy.allowedFirstArgs) {
    if (args.length === 0 || !policy.allowedFirstArgs.has(args[0])) {
      return { ok: false, error: `Guvenlik kilidi: '${bin}' alt komutu izinli degil.` };
    }
  }
  if (bin === "git") {
    const subcmd = args[0];
    const subArgs = args.slice(1);
    if (subcmd === "branch") {
      for (const arg of subArgs) {
        if (!GIT_BRANCH_ALLOWED_ARGS.has(arg)) {
          return {
            ok: false,
            error: `Guvenlik kilidi: 'git branch' icin yalnizca salt-okunur bayraklara izin verilir ('${arg}' engellendi).`,
          };
        }
      }
    }
    if (subcmd === "diff" || subcmd === "log") {
      for (const arg of subArgs) {
        if (/^--output(?:=|$)/i.test(arg)) {
          return {
            ok: false,
            error: `Guvenlik kilidi: 'git ${subcmd}' icin dosya yazma bayragi ('${arg}') engellendi.`,
          };
        }
      }
    }
  }
  return { ok: true, bin, args };
}

function createAgentOps({ addAutopilotLog, eventBus }) {
  function pushResult(title, detail) {
    if (typeof addAutopilotLog === "function") addAutopilotLog(title, detail);
    if (eventBus && typeof eventBus.broadcast === "function") {
      eventBus.broadcast("proactive_nudge", {
        id: "ops_" + Date.now(),
        time: new Date().toLocaleTimeString("tr-TR"),
        message: title + ": " + detail,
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
    const parsed = parseSafeCommand(cmd);
    if (!parsed.ok) {
      return Promise.resolve({ ok: false, blocked: true, message: parsed.error });
    }
    return new Promise((resolve) => {
      execFile(
        parsed.bin,
        parsed.args,
        { timeout: 10000, windowsHide: true, maxBuffer: 512 * 1024 },
        (err, stdout, stderr) => {
          const raw = (stdout || stderr || (err ? err.message : "Komut tamamlandi (cikti yok).")).toString().trim();
          const clean = raw.replace(/\s+/g, " ").slice(0, 350);
          pushResult("💻 Otonom Komut Ciktisi", clean || "Tamamlandi.");
          resolve({ ok: !err, message: clean || "Tamamlandi." });
        }
      );
    });
  }

  async function checkEndpointHealth(rawUrl) {
    const input = String(rawUrl || "").trim();
    if (!input) return { ok: false, message: "URL gerekli." };

    let url;
    try {
      url = normalizePublicHttpUrl(input);
    } catch {
      return {
        ok: false,
        blocked: true,
        message: "Güvenlik kilidi: Yalnızca herkese açık HTTP(S) adresleri denetlenebilir.",
      };
    }

    const safeDisplayUrl = scrubUrlCredentials(url);
    const t0 = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(url, { method: "GET", redirect: "manual", signal: ctrl.signal });
      const ms = Date.now() - t0;
      const isRedirect = res.status >= 300 && res.status < 400;
      const msg = isRedirect
        ? `${safeDisplayUrl} -> HTTP ${res.status} yönlendirme (${ms} ms, güvenlik için takip edilmedi)`
        : `${safeDisplayUrl} -> HTTP ${res.status} (${ms} ms)`;
      pushResult("🌐 Servis Saglik Testi", msg);
      return { ok: res.ok, status: res.status, message: msg };
    } catch (err) {
      const msg = `${safeDisplayUrl} -> ERISILEMEDI (${err.message})`;
      pushResult("⚠️ Servis Uyarisi", msg);
      return { ok: false, message: msg };
    } finally {
      clearTimeout(timer);
    }
  }

  return { runSafeCommand, checkEndpointHealth };
}

module.exports = { createAgentOps, BLOCKED_RE, ALLOWED_OPS_COMMANDS, GIT_BRANCH_ALLOWED_ARGS, parseSafeCommand };

