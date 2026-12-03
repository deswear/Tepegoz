const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFile } = require("child_process");
const { isOsSideEffectsDisabled } = require("../core/runtime-env");

const DOWNLOADS_DIR = path.join(os.homedir(), "Downloads");
const APPDATA_DIR = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
const STARTUP_DIR = path.join(APPDATA_DIR, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
const STARTUP_CMD_PATH = path.join(STARTUP_DIR, "Jarvis-AutoStart.cmd");
const DESKTOP_SHORTCUT_PATH = path.join(os.homedir(), "Desktop", "ARGUS-Asistan.url");

const DOWNLOAD_CATEGORIES = {
  "Jarvis-Belgeler": [".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".txt", ".csv", ".md"],
  "Jarvis-Gorseller": [".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".bmp", ".ico"],
  "Jarvis-Arsiv-Kurulum": [".zip", ".rar", ".7z", ".exe", ".msi", ".iso"],
  "Jarvis-Medya": [".mp4", ".mkv", ".mov", ".mp3", ".wav", ".flac", ".avi"],
};
const SKIP_EXTS = new Set([".tmp", ".crdownload", ".part", ".ini"]);

function getDownloadCategory(ext) {
  for (const [folder, exts] of Object.entries(DOWNLOAD_CATEGORIES)) {
    if (exts.includes(ext)) return folder;
  }
  return "Jarvis-Diger";
}

function openUrlInBrowser(url) {
  if (!/^https?:\/\/[^\s"'`<>]+$/i.test(url)) return false;
  if (isOsSideEffectsDisabled()) return true;
  execFile("powershell.exe", ["-NoProfile", "-Command", `Start-Process '${url.replace(/'/g, "''")}'`], () => {});
  return true;
}

function runWindowsApp(appKey) {
  const map = {
    calc: "calc.exe",
    notepad: "notepad.exe",
    explorer: "explorer.exe",
    taskmgr: "taskmgr.exe",
    settings: "ms-settings:",
  };
  const target = map[appKey];
  if (!target) return false;
  if (isOsSideEffectsDisabled()) return true;
  execFile("powershell.exe", ["-NoProfile", "-Command", `Start-Process '${target}'`], () => {});
  return true;
}

function lockWorkstation() {
  if (isOsSideEffectsDisabled()) return;
  execFile("rundll32.exe", ["user32.dll,LockWorkStation"], () => {});
}

function cleanTempFiles(logFn) {
  if (isOsSideEffectsDisabled()) {
    return {
      ok: true,
      skipped: true,
      message: "OS yan etkileri devre dışı (ARGUS_DISABLE_SIDE_EFFECTS=1); geçici dosya temizliği atlandı.",
      deleted: 0,
      freedMb: 0,
    };
  }
  const tempDir = os.tmpdir();
  let deleted = 0;
  let freedBytes = 0;
  try {
    const entries = fs.readdirSync(tempDir);
    for (const entry of entries) {
      const fullPath = path.join(tempDir, entry);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile()) {
          fs.unlinkSync(fullPath);
          deleted++;
          freedBytes += stat.size;
        }
      } catch {
        // skip locked files
      }
    }
  } catch {
    // ignore
  }
  const freedMb = Number((freedBytes / (1024 * 1024)).toFixed(1));
  if (logFn) {
    logFn("Otomatik Temp Temizliği", `${deleted} gereksiz dosya silindi (${freedMb} MB açıldı).`);
  }
  return {
    ok: true,
    message: `${deleted} geçici dosya temizlendi (${freedMb} MB alan açıldı).`,
    deleted,
    freedMb,
  };
}

function scanDownloads() {
  const summary = {
    totalFiles: 0,
    totalMb: 0,
    categories: {
      "Jarvis-Belgeler": 0,
      "Jarvis-Gorseller": 0,
      "Jarvis-Arsiv-Kurulum": 0,
      "Jarvis-Medya": 0,
      "Jarvis-Diger": 0,
    },
    downloadsDir: DOWNLOADS_DIR,
  };
  try {
    if (!fs.existsSync(DOWNLOADS_DIR)) return summary;
    const entries = fs.readdirSync(DOWNLOADS_DIR, { withFileTypes: true });
    let totalBytes = 0;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (SKIP_EXTS.has(ext)) continue;
      try {
        const stat = fs.statSync(path.join(DOWNLOADS_DIR, entry.name));
        totalBytes += stat.size;
        summary.totalFiles++;
        const cat = getDownloadCategory(ext);
        summary.categories[cat] = (summary.categories[cat] || 0) + 1;
      } catch {
        // skip
      }
    }
    summary.totalMb = Number((totalBytes / (1024 * 1024)).toFixed(1));
  } catch {
    // ignore
  }
  return summary;
}

function organizeDownloads(logFn) {
  if (isOsSideEffectsDisabled()) {
    return {
      ok: true,
      skipped: true,
      movedCount: 0,
      message: "OS yan etkileri devre dışı (ARGUS_DISABLE_SIDE_EFFECTS=1); İndirilenler düzenleme atlandı.",
    };
  }
  let movedCount = 0;
  try {
    if (!fs.existsSync(DOWNLOADS_DIR)) {
      return { ok: false, movedCount: 0, message: "İndirilenler klasörü bulunamadı." };
    }
    const entries = fs.readdirSync(DOWNLOADS_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (SKIP_EXTS.has(ext)) continue;

      const catFolder = getDownloadCategory(ext);
      const targetDir = path.join(DOWNLOADS_DIR, catFolder);
      fs.mkdirSync(targetDir, { recursive: true });

      const srcPath = path.join(DOWNLOADS_DIR, entry.name);
      let destPath = path.join(targetDir, entry.name);
      if (fs.existsSync(destPath)) {
        const base = path.basename(entry.name, ext);
        destPath = path.join(targetDir, `${base}_${Date.now()}${ext}`);
      }
      try {
        fs.renameSync(srcPath, destPath);
        movedCount++;
      } catch {
        // skip locked
      }
    }
  } catch (err) {
    return { ok: false, movedCount, message: `Düzenleme hatası: ${err.message}` };
  }
  if (logFn) {
    logFn("İndirilenler Düzenlendi", `${movedCount} dosya otomatik kategori klasörlerine taşındı.`);
  }
  return {
    ok: true,
    movedCount,
    message: `${movedCount} dosya otomatik alt klasörlere taşındı!`,
    scan: scanDownloads(),
  };
}

function readClipboardText() {
  if (isOsSideEffectsDisabled()) return Promise.resolve("");
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-Command", "Get-Clipboard -Raw"], { timeout: 4000 }, (err, stdout) => {
      if (err) return resolve("");
      resolve(String(stdout || "").trim());
    });
  });
}

function isWindowsPlatform(opts) {
  if (opts && typeof opts.platform === "string") return opts.platform === "win32";
  return process.platform === "win32";
}

function isAutoStartEnabled(opts) {
  if (!isWindowsPlatform(opts)) return false;
  try {
    return fs.existsSync(STARTUP_CMD_PATH);
  } catch {
    return false;
  }
}

function setAutoStart(enable, batPath, logFn, opts) {
  if (!isWindowsPlatform(opts)) {
    return {
      ok: false,
      enabled: false,
      skipped: true,
      reason: "windows_only",
      message: "Windows oto-başlatma yalnızca win32 ortamında desteklenir.",
    };
  }
  if (isOsSideEffectsDisabled()) {
    return { ok: true, enabled: false, skipped: true, reason: "side_effects_disabled" };
  }
  try {
    if (enable) {
      fs.mkdirSync(STARTUP_DIR, { recursive: true });
      const content = `@echo off\r\nstart "" /min "${batPath}"\r\n`;
      fs.writeFileSync(STARTUP_CMD_PATH, content, "utf8");
      if (logFn) logFn("Windows Oto-Başlatma Açıldı", "Bilgisayar açıldığında TEPEGÖZ arka planda kendisi başlayacak.");
      return { ok: true, enabled: true };
    } else {
      if (fs.existsSync(STARTUP_CMD_PATH)) fs.unlinkSync(STARTUP_CMD_PATH);
      if (logFn) logFn("Windows Oto-Başlatma Kapatıldı", "Başlangıç kısayolu kaldırıldı.");
      return { ok: true, enabled: false };
    }
  } catch (err) {
    return { ok: false, enabled: isAutoStartEnabled(opts), error: err.message };
  }
}

function ensureDesktopShortcut(port, opts) {
  if (!isWindowsPlatform(opts)) {
    return { ok: false, skipped: true, reason: "windows_only" };
  }
  if (isOsSideEffectsDisabled()) {
    return { ok: true, skipped: true, reason: "side_effects_disabled" };
  }
  try {
    const home = os.homedir();
    const candidateDirs = [
      path.join(home, "Desktop"),
      path.join(home, "Masaüstü"),
      path.join(home, "OneDrive", "Desktop"),
      path.join(home, "OneDrive", "Masaüstü"),
    ];
    let desktopAppHtml = null;
    try {
      const desktopMod = require("../api/desktop-app");
      desktopAppHtml = desktopMod && desktopMod.DESKTOP_APP_HTML;
    } catch {
      // ignore
    }

    for (const dir of candidateDirs) {
      if (fs.existsSync(dir)) {
        fs.writeFileSync(path.join(dir, "ARGUS-Asistan.url"), `[InternetShortcut]\r\nURL=http://localhost:${port}\r\n`, "utf8");
        fs.writeFileSync(path.join(dir, "ARGUS-Trader-Kar-Zarar.url"), `[InternetShortcut]\r\nURL=http://localhost:${port}/desktop\r\n`, "utf8");
        if (desktopAppHtml) {
          fs.writeFileSync(path.join(dir, "ARGUS-Masaustu-Kar-Zarar.html"), desktopAppHtml, "utf8");
        }
      }
    }
    return { ok: true, skipped: false };
  } catch {
    return { ok: false, skipped: false };
  }
}

module.exports = {
  STARTUP_CMD_PATH,
  openUrlInBrowser,
  runWindowsApp,
  lockWorkstation,
  cleanTempFiles,
  scanDownloads,
  organizeDownloads,
  readClipboardText,
  isAutoStartEnabled,
  setAutoStart,
  ensureDesktopShortcut,
};
