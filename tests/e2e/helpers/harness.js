"use strict";

const http = require("node:http");
const net = require("node:net");
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_SOURCE_DIR = path.resolve(__dirname, "..", "..", "..");
const MAX_LOG_BYTES = 128 * 1024;
const SKIP_STAGED_RE = /\.(?:lock|pid|tmp|bak|corrupt\.[^/\\]+)$/i;
const FORBIDDEN_COPY_DIRS = new Set(["node_modules", ".git", "tests", ".agents"]);

function appendRingBuffer(current, chunk, maxBytes = MAX_LOG_BYTES) {
  const next = current + chunk;
  if (Buffer.byteLength(next, "utf8") <= maxBytes) return next;
  const buf = Buffer.from(next, "utf8");
  return buf.subarray(buf.length - maxBytes).toString("utf8");
}

function getFreePort(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessRunning(child) {
  return Boolean(child && child.pid && child.exitCode === null && child.signalCode === null);
}

function killProcessTreeWindows(pid) {
  if (!pid || process.platform !== "win32") return;
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
  } catch {
    // Ignore errors when process already exited (e.g. exit code 128)
  }
}

async function removeDirWithRetries(targetDir) {
  if (!targetDir || !fs.existsSync(targetDir)) return;
  const retryableCodes = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EACCES"]);
  const maxAttempts = 8;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.rmSync(targetDir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
      return;
    } catch (err) {
      if (!retryableCodes.has(err.code) || attempt === maxAttempts) {
        throw err;
      }
      await delay(100 * attempt);
    }
  }
}

function resolveSafePath(rootDir, relPath) {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.includes("\0")) {
    throw new Error(`Invalid relative path: ${JSON.stringify(relPath)}`);
  }
  if (path.isAbsolute(relPath) || /^[a-zA-Z]:/.test(relPath)) {
    throw new Error(`Path traversal rejected (absolute/drive path): ${relPath}`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`Path traversal rejected (escapes root): ${relPath}`);
  }
  return resolvedTarget;
}

function stripTransientLockFiles(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name === ".pid" || /\.(?:lock|pid)$/i.test(entry.name)) {
      fs.rmSync(path.join(dirPath, entry.name), { force: true });
    }
  }
}

function stageWorkspace({ sourceDir, tempDir, dataDir, copyFiles, seedFiles, isolateUserDirs, stripDataDirLocks }) {
  const appDir = path.join(tempDir, "app");
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const serverSrc = path.join(sourceDir, "server.js");
  if (!fs.existsSync(serverSrc)) {
    throw new Error(`Cannot stage isolated server: missing server.js in ${sourceDir}`);
  }
  fs.copyFileSync(serverSrc, path.join(appDir, "server.js"));

  for (const optionalFile of ["index.html", "package.json", "Baslat-Jarvis.bat"]) {
    const srcPath = path.join(sourceDir, optionalFile);
    if (fs.existsSync(srcPath) && fs.statSync(srcPath).isFile()) {
      fs.copyFileSync(srcPath, path.join(appDir, optionalFile));
    }
  }

  const srcDir = path.join(sourceDir, "src");
  if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
    fs.cpSync(srcDir, path.join(appDir, "src"), {
      recursive: true,
      filter: (srcPath) => {
        const base = path.basename(srcPath);
        if (FORBIDDEN_COPY_DIRS.has(base)) return false;
        if (SKIP_STAGED_RE.test(base)) return false;
        return true;
      },
    });
  }

  if (Array.isArray(copyFiles)) {
    for (const rel of copyFiles) {
      const safeSrc = resolveSafePath(sourceDir, rel);
      const safeDst = resolveSafePath(appDir, rel);
      if (!fs.existsSync(safeSrc)) {
        throw new Error(`copyFiles entry not found: ${safeSrc}`);
      }
      const stat = fs.statSync(safeSrc);
      if (stat.isDirectory()) {
        fs.cpSync(safeSrc, safeDst, {
          recursive: true,
          filter: (p) => !FORBIDDEN_COPY_DIRS.has(path.basename(p)) && !SKIP_STAGED_RE.test(path.basename(p)),
        });
      } else {
        fs.mkdirSync(path.dirname(safeDst), { recursive: true });
        fs.copyFileSync(safeSrc, safeDst);
      }
    }
  }

  stripTransientLockFiles(appDir);
  if (dataDir !== appDir && stripDataDirLocks) {
    stripTransientLockFiles(dataDir);
  }

  const sandboxRoot = path.join(tempDir, "_sandbox");
  const homeDir = path.join(sandboxRoot, "home");
  const desktopDir = path.join(homeDir, "Desktop");
  const downloadsDir = path.join(homeDir, "Downloads");
  const appDataDir = path.join(homeDir, "AppData", "Roaming");
  const startupDir = path.join(appDataDir, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
  const localAppDataDir = path.join(homeDir, "AppData", "Local");
  const tmpDir = path.join(sandboxRoot, "tmp");

  if (isolateUserDirs) {
    for (const dir of [homeDir, desktopDir, downloadsDir, appDataDir, startupDir, localAppDataDir, tmpDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const writeStateFile = (filename, content) => {
    const target = resolveSafePath(dataDir, filename);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (Buffer.isBuffer(content) || typeof content === "string") {
      fs.writeFileSync(target, content, Buffer.isBuffer(content) ? undefined : "utf8");
    } else {
      fs.writeFileSync(target, JSON.stringify(content, null, 2), "utf8");
    }
    return target;
  };

  const readStateFile = (filename) => {
    const target = resolveSafePath(dataDir, filename);
    return fs.readFileSync(target, "utf8");
  };

  if (seedFiles && typeof seedFiles === "object") {
    for (const [filename, content] of Object.entries(seedFiles)) {
      writeStateFile(filename, content);
    }
  }

  return {
    appDir,
    homeDir,
    desktopDir,
    downloadsDir,
    appDataDir,
    startupDir,
    localAppDataDir,
    tmpDir,
    writeStateFile,
    readStateFile,
  };
}

function tryJsonParse(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function probeHttpStatus(url, timeoutMs = 450) {
  return new Promise((resolve) => {
    const req = http.get(
      url,
      { agent: false, headers: { Connection: "close" } },
      (res) => {
        res.resume();
        res.once("end", () => {
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 400, status: res.statusCode });
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("Probe timeout"));
    });
    req.once("error", () => {
      resolve({ ok: false, status: 0 });
    });
  });
}

async function startIsolatedServer(options = {}) {
  const sourceDir = options.sourceDir ? path.resolve(options.sourceDir) : DEFAULT_SOURCE_DIR;
  const readyPath = options.readyPath || "/api/status";
  const readyTimeoutMs = options.readyTimeoutMs ?? 10000;
  const pollIntervalMs = options.pollIntervalMs ?? 50;
  const isolateUserDirs = options.isolateUserDirs !== false;
  const strictPort = options.strictPort === true;
  const keepTempDirOnStop = Boolean(options.keepTempDirOnStop);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-e2e-"));
  const dataDir = options.dataDir ? path.resolve(options.dataDir) : path.join(tempDir, "app");

  let staged;
  try {
    staged = stageWorkspace({
      sourceDir,
      tempDir,
      dataDir,
      copyFiles: options.copyFiles,
      seedFiles: options.seedFiles,
      isolateUserDirs,
      stripDataDirLocks: options.stripDataDirLocks === true,
    });
  } catch (err) {
    await removeDirWithRetries(tempDir).catch(() => {});
    throw err;
  }

  let currentRequestedPort = options.port || (await getFreePort("127.0.0.1"));
  let currentPort = currentRequestedPort;
  let portFallbackUsed = false;
  let currentBaseUrl = `http://127.0.0.1:${currentPort}`;
  let currentChild = null;
  let currentExitCode = null;
  let currentSignal = null;
  let currentStdout = "";
  let currentStderr = "";
  let currentCombined = "";
  let emergencyExitHandler = null;
  let httpAgent = new http.Agent({ keepAlive: Boolean(options.keepAlive) });
  let stopPromise = null;

  function detachEmergencyHandler() {
    if (emergencyExitHandler) {
      process.off("exit", emergencyExitHandler);
      emergencyExitHandler = null;
    }
  }

  async function stopChildProcess() {
    if (httpAgent) {
      try {
        httpAgent.destroy();
      } catch {
        // ignore
      }
    }

    const child = currentChild;
    if (child && isProcessRunning(child)) {
      const waitForClose = (timeoutMs) =>
        new Promise((resolve) => {
          if (!isProcessRunning(child)) return resolve(true);
          let settled = false;
          const timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              child.off("close", onClose);
              resolve(false);
            }
          }, timeoutMs);
          timer.unref();
          const onClose = () => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(true);
            }
          };
          child.once("close", onClose);
        });

      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      const exitedGracefully = await waitForClose(1500);
      if (!exitedGracefully && isProcessRunning(child)) {
        if (process.platform === "win32") {
          killProcessTreeWindows(child.pid);
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
        await waitForClose(2000);
      }
    }

    detachEmergencyHandler();
  }

  async function stop(stopOpts = {}) {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      await stopChildProcess();
      const preserve = Boolean(stopOpts.keepTempDir || keepTempDirOnStop);
      if (!preserve) {
        await removeDirWithRetries(tempDir);
      }
    })();
    return stopPromise;
  }

  async function spawnAndWait({ requestedPort, envOverrides, customReadyPath, customTimeoutMs }) {
    currentRequestedPort = requestedPort;
    currentPort = requestedPort;
    portFallbackUsed = false;
    currentBaseUrl = `http://127.0.0.1:${currentPort}`;
    currentExitCode = null;
    currentSignal = null;
    currentStdout = "";
    currentStderr = "";
    currentCombined = "";

    const childEnv = {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(requestedPort),
      ARGUS_PORT: String(requestedPort),
      ARGUS_HOST: "127.0.0.1",
      ARGUS_DATA_DIR: dataDir,
      ARGUS_DISABLE_SIDE_EFFECTS: options.allowOsSideEffects ? "0" : "1",
      ARGUS_NO_OS_SIDE_EFFECTS: options.allowOsSideEffects ? "0" : "1",
      ARGUS_NO_AUTOSTART: options.allowOsSideEffects ? "0" : "1",
      ARGUS_DISABLE_SHORTCUT: options.allowOsSideEffects ? "0" : "1",
      ARGUS_TEST_MODE: "1",
      GEMINI_API_KEY: "",
    };

    if (isolateUserDirs) {
      childEnv.USERPROFILE = staged.homeDir;
      childEnv.HOME = staged.homeDir;
      childEnv.APPDATA = staged.appDataDir;
      childEnv.LOCALAPPDATA = staged.localAppDataDir;
      childEnv.TEMP = staged.tmpDir;
      childEnv.TMP = staged.tmpDir;
      childEnv.ARGUS_DOWNLOADS_DIR = staged.downloadsDir;
    }

    const mergedEnv = { ...(options.env || {}), ...(envOverrides || {}) };
    for (const [key, val] of Object.entries(mergedEnv)) {
      if (val === undefined) {
        delete childEnv[key];
      } else {
        childEnv[key] = String(val);
      }
    }

    const entryScript = path.join(staged.appDir, "server.js");
    const child = spawn(process.execPath, [entryScript], {
      cwd: staged.appDir,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });
    currentChild = child;

    emergencyExitHandler = () => {
      if (isProcessRunning(child)) {
        if (process.platform === "win32") {
          killProcessTreeWindows(child.pid);
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    };
    process.once("exit", emergencyExitHandler);

    function extractServerPortFromStdout(stdoutText) {
      if (!stdoutText) return null;
      const lineUrlRe = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d+)/gi;
      const bindLineRe = /listening|running|calisiyor|çalışıyor|ARGUS|TEPEG|Mikro/i;
      const lines = stdoutText.split(/\r?\n/);
      let preferredPort = null;
      let latestPort = null;

      for (const line of lines) {
        lineUrlRe.lastIndex = 0;
        let m;
        let lineLastPort = null;
        while ((m = lineUrlRe.exec(line)) !== null) {
          const p = Number(m[1]);
          if (Number.isInteger(p) && p > 0 && p <= 65535) {
            lineLastPort = p;
            latestPort = p;
          }
        }
        if (lineLastPort !== null && bindLineRe.test(line)) {
          preferredPort = lineLastPort;
        }
      }

      return preferredPort !== null ? preferredPort : latestPort;
    }

    let loggedPort = null;

    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      currentStdout = appendRingBuffer(currentStdout, text);
      currentCombined = appendRingBuffer(currentCombined, text);
      const detectedPort = extractServerPortFromStdout(currentStdout);
      if (detectedPort !== null) {
        loggedPort = detectedPort;
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      currentStderr = appendRingBuffer(currentStderr, text);
      currentCombined = appendRingBuffer(currentCombined, text);
    });

    child.once("exit", (code, signal) => {
      currentExitCode = code;
      currentSignal = signal;
    });

    const timeoutMs = customTimeoutMs ?? readyTimeoutMs;
    const pathToCheck = customReadyPath || readyPath;
    const normalizedPath = pathToCheck.startsWith("/") ? pathToCheck : `/${pathToCheck}`;
    const deadline = Date.now() + timeoutMs;

    const buildFailureError = (reason) => {
      return new Error(
        `Isolated server readiness failed: ${reason}\n` +
        `  requestedPort: ${requestedPort}\n` +
        `  actualPort: ${loggedPort ?? "unknown"}\n` +
        `  exitCode: ${currentExitCode}, signal: ${currentSignal}\n` +
        `  tempDir: ${tempDir}\n` +
        `  dataDir: ${dataDir}\n` +
        `  stdout:\n${currentStdout || "<empty>"}\n` +
        `  stderr:\n${currentStderr || "<empty>"}`
      );
    };

    try {
      while (Date.now() < deadline) {
        if (currentExitCode !== null || currentSignal !== null) {
          throw buildFailureError(`process exited prematurely before becoming ready`);
        }

        if (/EADDRINUSE|EACCES/i.test(currentStderr)) {
          throw buildFailureError(`stderr reported unrecoverable bind error`);
        }

        if (loggedPort !== null) {
          const probe = await probeHttpStatus(`http://127.0.0.1:${loggedPort}${normalizedPath}`);
          if (probe.ok) {
            if (strictPort && loggedPort !== requestedPort) {
              throw buildFailureError(
                `Server bound port ${loggedPort} instead of requested PORT=${requestedPort}`
              );
            }
            currentPort = loggedPort;
            portFallbackUsed = loggedPort !== requestedPort;
            currentBaseUrl = `http://127.0.0.1:${currentPort}`;
            return;
          }
        }
        if (loggedPort === null || loggedPort !== requestedPort) {
          const probe = await probeHttpStatus(`http://127.0.0.1:${requestedPort}${normalizedPath}`);
          if (probe.ok) {
            currentPort = requestedPort;
            portFallbackUsed = false;
            currentBaseUrl = `http://127.0.0.1:${currentPort}`;
            return;
          }
        }

        await delay(pollIntervalMs);
      }

      throw buildFailureError(`timed out after ${timeoutMs}ms waiting for ${normalizedPath}`);
    } catch (err) {
      await stop();
      throw err;
    }
  }

  await spawnAndWait({ requestedPort: currentRequestedPort });

  if (options.t && typeof options.t.after === "function") {
    options.t.after(() => stop());
  }

  function request(urlPath, reqOpts = {}) {
    const {
      method = "GET",
      headers = {},
      body,
      rawBody,
      timeoutMs = 10000,
    } = reqOpts;

    const targetUrl = new URL(urlPath, currentBaseUrl);
    const outHeaders = { ...headers };

    let payloadBuf = null;
    if (rawBody !== undefined) {
      payloadBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), "utf8");
    } else if (body !== undefined) {
      if (Buffer.isBuffer(body)) {
        payloadBuf = body;
      } else if (typeof body === "string") {
        payloadBuf = Buffer.from(body, "utf8");
      } else {
        payloadBuf = Buffer.from(JSON.stringify(body), "utf8");
        const hasCt = Object.keys(outHeaders).some((k) => k.toLowerCase() === "content-type");
        if (!hasCt) {
          outHeaders["Content-Type"] = "application/json; charset=utf-8";
        }
      }
    }

    if (payloadBuf !== null) {
      const hasCl = Object.keys(outHeaders).some((k) => k.toLowerCase() === "content-length");
      if (!hasCl) {
        outHeaders["Content-Length"] = String(payloadBuf.length);
      }
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const req = http.request(
        targetUrl,
        {
          method,
          headers: outHeaders,
          agent: httpAgent,
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.once("error", (err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          });
          res.once("end", () => {
            if (!settled) {
              settled = true;
              const buffer = Buffer.concat(chunks);
              const text = buffer.toString("utf8");
              resolve({
                status: res.statusCode || 0,
                headers: res.headers,
                text,
                json: tryJsonParse(text),
                buffer,
              });
            }
          });
        }
      );

      req.setTimeout(timeoutMs, () => {
        if (!settled) {
          settled = true;
          const err = new Error(`HTTP request timed out after ${timeoutMs}ms: ${method} ${targetUrl.pathname}`);
          req.destroy(err);
          reject(err);
        }
      });

      req.once("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      if (payloadBuf !== null) {
        req.write(payloadBuf);
      }
      req.end();
    });
  }

  return {
    get baseUrl() { return currentBaseUrl; },
    get port() { return currentPort; },
    get requestedPort() { return currentRequestedPort; },
    get portFallbackUsed() { return portFallbackUsed; },
    tempDir,
    dataDir,
    appDir: staged.appDir,
    homeDir: staged.homeDir,
    downloadsDir: staged.downloadsDir,
    get pid() { return currentChild ? currentChild.pid : null; },
    request,
    stop,
    readStateFile: staged.readStateFile,
    writeStateFile: staged.writeStateFile,
    getLogs: () => ({
      stdout: currentStdout,
      stderr: currentStderr,
      combined: currentCombined,
      exitCode: currentExitCode,
      signal: currentSignal,
    }),
  };
}

module.exports = {
  startIsolatedServer,
  getFreePort,
  DEFAULT_SOURCE_DIR,
};
