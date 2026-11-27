const os = require("os");
const { execFile } = require("child_process");
const eventBus = require("../core/event-bus");
const { isOsSideEffectsDisabled } = require("../core/runtime-env");

let cachedProcesses = [];
let lastProcessScanMs = 0;
const PROCESS_CACHE_TTL_MS = 60000; // 60s cache to eliminate background CPU spikes

function getLanIp() {
  try {
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const net of nets[name] || []) {
        if (net.family === "IPv4" && !net.internal) {
          return net.address;
        }
      }
    }
  } catch {
    // ignore
  }
  return "127.0.0.1";
}

function parseCsvLine(line) {
  const fields = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      fields.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

function getTopRamProcesses(force = false) {
  if (isOsSideEffectsDisabled()) {
    return Promise.resolve([]);
  }
  const now = Date.now();
  if (!force && cachedProcesses.length > 0 && now - lastProcessScanMs < PROCESS_CACHE_TTL_MS) {
    return Promise.resolve(cachedProcesses);
  }

  return new Promise((resolve) => {
    execFile("tasklist.exe", ["/FO", "CSV", "/NH"], { timeout: 3500 }, (err, stdout) => {
      if (err || !stdout) {
        resolve(cachedProcesses);
        return;
      }
      try {
        const grouped = new Map();
        const lines = stdout.split(/\r?\n/);
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          const cols = parseCsvLine(line);
          if (cols.length < 5) continue;
          const procName = cols[0].replace(/\.exe$/i, "").trim();
          const memDigits = cols[4].replace(/[^0-9]/g, "");
          const memKb = Number(memDigits || 0);
          if (!procName || !Number.isFinite(memKb)) continue;

          const prev = grouped.get(procName) || { name: procName, count: 0, kb: 0 };
          prev.count += 1;
          prev.kb += memKb;
          grouped.set(procName, prev);
        }

        const top6 = Array.from(grouped.values())
          .map((item) => ({
            name: item.name,
            count: item.count,
            memMb: Number((item.kb / 1024).toFixed(1)),
          }))
          .sort((a, b) => b.memMb - a.memMb)
          .slice(0, 6);

        cachedProcesses = top6;
        lastProcessScanMs = Date.now();
        resolve(top6);
      } catch {
        resolve(cachedProcesses);
      }
    });
  });
}

function runRamBoost(logFn) {
  if (isOsSideEffectsDisabled()) {
    const freeMb = Math.round(os.freemem() / (1024 * 1024));
    return Promise.resolve({
      ok: true,
      skipped: true,
      beforeFreeMb: freeMb,
      afterFreeMb: freeMb,
      freedMb: 0,
      message: "OS yan etkileri devre dışı (ARGUS_DISABLE_SIDE_EFFECTS=1); RAM Boost atlandı.",
    });
  }
  return new Promise((resolve) => {
    const beforeFreeMb = Math.round(os.freemem() / (1024 * 1024));
    const ps = `
      Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class MemTrim { [DllImport("psapi.dll")] public static extern bool EmptyWorkingSet(IntPtr hProcess); }';
      Get-Process | ForEach-Object { try { if ($_.MainWindowHandle -eq 0 -and $_.ProcessName -ne 'node') { [void][MemTrim]::EmptyWorkingSet($_.Handle) } } catch {} }
    `;
    execFile("powershell.exe", ["-NoProfile", "-Command", ps], { timeout: 6000 }, () => {
      const afterFreeMb = Math.round(os.freemem() / (1024 * 1024));
      const freedMb = Math.max(0, afterFreeMb - beforeFreeMb);
      if (logFn) {
        logFn("RAM Boost Çalıştı", `Boş bellek ${beforeFreeMb} MB -> ${afterFreeMb} MB (+${freedMb} MB açıldı).`);
      }
      lastProcessScanMs = 0;
      eventBus.broadcast("ram_boost", { beforeFreeMb, afterFreeMb, freedMb });
      resolve({
        ok: true,
        beforeFreeMb,
        afterFreeMb,
        freedMb,
        message: `RAM Boost tamam! Boş bellek ${beforeFreeMb} MB -> ${afterFreeMb} MB (+${freedMb} MB rahatladı).`,
      });
    });
  });
}

function runCmdAsync(exe, args, timeout = 5000) {
  if (isOsSideEffectsDisabled()) {
    return Promise.resolve({ ok: false, stdout: "" });
  }
  return new Promise((resolve) => {
    execFile(exe, args, { timeout }, (err, stdout) => {
      resolve({ ok: !err, stdout: String(stdout || "").trim() });
    });
  });
}

async function runThermalCoolDown(logFn) {
  if (isOsSideEffectsDisabled()) {
    const freeMb = Math.round(os.freemem() / (1024 * 1024));
    return {
      ok: true,
      skipped: true,
      beforeFreeMb: freeMb,
      afterFreeMb: freeMb,
      freedMb: 0,
      wslShutdown: false,
      balancedPowerPlan: false,
      message: "OS yan etkileri devre dışı (ARGUS_DISABLE_SIDE_EFFECTS=1); Termal Soğutma atlandı.",
    };
  }
  const beforeFreeMb = Math.round(os.freemem() / (1024 * 1024));

  // 1. Shut down idle WSL2 Linux VM (frees vmmemWSL CPU + RAM immediately)
  const wslRes = await runCmdAsync("wsl.exe", ["--shutdown"], 5000);

  // 2. Switch Windows Power Plan to Balanced (381b4222-f694-41f0-9685-ff5bb260df2e)
  // Prevents constant turbo boost overheating & sudden 0.8 GHz thermal throttle freezes
  const pwrRes = await runCmdAsync(
    "powercfg.exe",
    ["/setactive", "381b4222-f694-41f0-9685-ff5bb260df2e"],
    3000
  );

  // 3. Trim background process working sets to relieve Memory Compression thrashing
  const boostRes = await runRamBoost(null);
  const afterFreeMb = boostRes.afterFreeMb;
  const totalFreedMb = Math.max(0, afterFreeMb - beforeFreeMb);

  const summary = `Termal Soğutma tamam! WSL2 kapatıldı (${wslRes.ok ? "OK" : "Atlandı"}), Güç Planı Dengeli (${pwrRes.ok ? "OK" : "Atlandı"}), RAM ${beforeFreeMb} MB -> ${afterFreeMb} MB (+${totalFreedMb} MB açıldı).`;

  if (logFn) {
    logFn("❄️ Termal Soğutma & Donma Çözümü", summary);
  }
  eventBus.broadcast("cool_down", { beforeFreeMb, afterFreeMb, totalFreedMb });

  return {
    ok: true,
    beforeFreeMb,
    afterFreeMb,
    freedMb: totalFreedMb,
    wslShutdown: wslRes.ok,
    balancedPowerPlan: pwrRes.ok,
    message: summary,
  };
}

function getSystemTelemetry(activePort) {
  const totalMemGb = Number((os.totalmem() / 1024 ** 3).toFixed(1));
  const freeMemGb = Number((os.freemem() / 1024 ** 3).toFixed(1));
  const ramUsedPct = Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 100);
  const uptimeHrs = Number((os.uptime() / 3600).toFixed(1));
  const cpus = os.cpus();
  const lanIp = getLanIp();

  return {
    hostname: os.hostname(),
    platform: os.platform(),
    cpuModel: cpus[0]?.model || "CPU",
    cpuCores: cpus.length,
    totalMemGb,
    freeMemGb,
    ramUsedPct,
    uptimeHrs,
    lanIp,
    lanUrl: `http://${lanIp}:${activePort}`,
  };
}

module.exports = {
  getLanIp,
  getTopRamProcesses,
  runRamBoost,
  runThermalCoolDown,
  getSystemTelemetry,
};
