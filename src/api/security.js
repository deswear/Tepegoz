const crypto = require("crypto");
const { DPAPI_PREFIX, sealSecret, unsealSecret } = require("../core/dpapi-vault");

const LOCAL_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const MUTATING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);
const PUBLIC_GET_PATHS = new Set(["/", "/mobile", "/desktop", "/widget", "/manifest.json", "/sw.js", "/icon.svg", "/api/security"]);
const MAX_FAILED_ATTEMPT_ENTRIES = 1000;

function hashPin(pin, salt) {
  return crypto.scryptSync(String(pin), String(salt), 32).toString("hex");
}

function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function safeEqualUtf8(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sealedOrUndefined(secret) {
  const sealed = sealSecret(secret);
  return typeof sealed === "string" && sealed.startsWith(DPAPI_PREFIX) ? sealed : undefined;
}

function isLocalRequest(req) {
  const addr = String(req?.socket?.remoteAddress || "");
  return LOCAL_ADDRESSES.has(addr);
}

function isAllowedOrigin(req) {
  const origin = req?.headers?.origin;
  if (!origin) return true;
  if (typeof origin !== "string") return false;
  const host = req?.headers?.host;
  if (!host || typeof host !== "string") return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

function extractCredential(req) {
  const headerPin = req?.headers?.["x-argus-pin"];
  if (typeof headerPin === "string" && headerPin.trim()) {
    return headerPin.trim();
  }
  const headerToken = req?.headers?.["x-argus-token"];
  if (typeof headerToken === "string" && headerToken.trim()) {
    return headerToken.trim();
  }
  const auth = req?.headers?.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  return "";
}

function createSecurityGuard({ securityFile, storage, initialConfig = {} } = {}) {
  const saved = securityFile && storage ? storage.readJson(securityFile, null) : null;
  const unsealedTokenSecret =
    typeof saved?.tokenSecret === "string" ? unsealSecret(saved.tokenSecret) : "";
  const state = {
    lanLockEnabled: Boolean(saved?.lanLockEnabled),
    pinHash: typeof saved?.pinHash === "string" ? saved.pinHash : null,
    pinSalt: typeof saved?.pinSalt === "string" ? saved.pinSalt : null,
    requireLocalhostAuth: Boolean(saved?.requireLocalhostAuth),
    tokenSecret:
      unsealedTokenSecret.length >= 32
        ? unsealedTokenSecret
        : crypto.randomBytes(32).toString("hex"),
  };

  if (typeof initialConfig.lanLockEnabled === "boolean") {
    state.lanLockEnabled = initialConfig.lanLockEnabled;
  }
  if (typeof initialConfig.requireLocalhostAuth === "boolean") {
    state.requireLocalhostAuth = initialConfig.requireLocalhostAuth;
  }
  if (typeof initialConfig.pin === "string" && initialConfig.pin.trim().length >= 4) {
    state.pinSalt = crypto.randomBytes(16).toString("hex");
    state.pinHash = hashPin(initialConfig.pin.trim(), state.pinSalt);
  }

  const failedAttempts = new Map();
  const RATE_LIMIT_WINDOW_MS = Number(initialConfig.rateLimitWindowMs) || 60 * 1000;
  const RATE_LIMIT_MAX_FAILURES = Number(initialConfig.rateLimitMaxFailures) || 15;
  const MAX_INTRUSION_ALERTS = 50;
  const intrusionAlerts = [];

  const envProxyHops = Number.parseInt(process.env.ARGUS_TRUST_PROXY || "", 10);
  const configProxyHops = Number.parseInt(initialConfig.trustProxyHops, 10);
  const TRUST_PROXY_HOPS = Math.min(
    5,
    Math.max(0, Number.isFinite(configProxyHops) ? configProxyHops : Number.isFinite(envProxyHops) ? envProxyHops : 0)
  );

  function clientKey(req) {
    const socketAddr = String(req?.socket?.remoteAddress || "unknown");
    if (TRUST_PROXY_HOPS < 1) return socketAddr;
    // Only entries appended by our own proxies are trusted; the client can forge the left side.
    const raw = req?.headers?.["x-forwarded-for"];
    const hops = (Array.isArray(raw) ? raw.join(",") : String(raw || ""))
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
    const candidate = hops.length >= TRUST_PROXY_HOPS ? hops[hops.length - TRUST_PROXY_HOPS] : "";
    return candidate && candidate.length <= 64 ? candidate : socketAddr;
  }

  function recordIntrusionAlert(req, pathname, reason) {
    const entry = {
      ts: new Date().toISOString(),
      ip: clientKey(req),
      path: String(pathname || "/").split("?")[0].slice(0, 120),
      reason: String(reason || "unauthorized").slice(0, 80),
    };
    intrusionAlerts.push(entry);
    if (intrusionAlerts.length > MAX_INTRUSION_ALERTS) {
      intrusionAlerts.splice(0, intrusionAlerts.length - MAX_INTRUSION_ALERTS);
    }
    return entry;
  }

  function getRetryAfterSeconds(req) {
    const key = clientKey(req);
    const rec = failedAttempts.get(key);
    const remainingMs = rec
      ? Math.max(0, RATE_LIMIT_WINDOW_MS - (Date.now() - rec.windowStart))
      : RATE_LIMIT_WINDOW_MS;
    return Math.max(1, Math.ceil(remainingMs / 1000));
  }

  function isRateLimited(req) {
    const key = clientKey(req);
    const now = Date.now();
    const rec = failedAttempts.get(key);
    if (!rec) return false;
    if (now - rec.windowStart > RATE_LIMIT_WINDOW_MS) {
      failedAttempts.delete(key);
      return false;
    }
    return rec.count >= RATE_LIMIT_MAX_FAILURES;
  }

  function recordAuthFailure(req, pathname = "/", reason = "unauthorized") {
    const key = clientKey(req);
    const now = Date.now();
    const rec = failedAttempts.get(key);
    if (!rec || now - rec.windowStart > RATE_LIMIT_WINDOW_MS) {
      if (!rec && failedAttempts.size >= MAX_FAILED_ATTEMPT_ENTRIES) {
        for (const [k, v] of failedAttempts.entries()) {
          if (now - v.windowStart > RATE_LIMIT_WINDOW_MS) failedAttempts.delete(k);
        }
        while (failedAttempts.size >= MAX_FAILED_ATTEMPT_ENTRIES) {
          const oldest = failedAttempts.keys().next().value;
          if (oldest === undefined) break;
          failedAttempts.delete(oldest);
        }
      }
      failedAttempts.set(key, { windowStart: now, count: 1 });
    } else {
      rec.count += 1;
    }
    recordIntrusionAlert(req, pathname, reason);
  }

  function clearAuthFailures(req) {
    failedAttempts.delete(clientKey(req));
  }

  function verifyPin(pin) {
    if (!state.pinHash || !state.pinSalt) return false;
    if (typeof pin !== "string" || !pin || pin.length > 128) return false;
    const candidate = hashPin(pin, state.pinSalt);
    return safeEqualHex(candidate, state.pinHash);
  }

  function issueToken(ttlMs = 24 * 60 * 60 * 1000) {
    const payload = Buffer.from(
      JSON.stringify({ iat: Date.now(), exp: Date.now() + ttlMs }),
      "utf8"
    ).toString("base64url");
    const sig = crypto
      .createHmac("sha256", state.tokenSecret)
      .update(payload)
      .digest("base64url");
    return `${payload}.${sig}`;
  }

  function verifyToken(token) {
    if (typeof token !== "string" || !token.includes(".")) return false;
    const parts = token.split(".");
    if (parts.length !== 2) return false;
    const [payload, sig] = parts;
    if (!payload || !sig) return false;
    const expectedSig = crypto
      .createHmac("sha256", state.tokenSecret)
      .update(payload)
      .digest("base64url");
    if (!safeEqualUtf8(sig, expectedSig)) return false;
    try {
      const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      return Number.isFinite(decoded?.exp) && decoded.exp > Date.now();
    } catch {
      return false;
    }
  }

  function isCredentialValid(req) {
    const cred = extractCredential(req);
    if (!cred) return false;
    return verifyToken(cred) || verifyPin(cred);
  }

  function authorizeRequest(req, pathname) {
    const method = String(req?.method || "GET").toUpperCase();
    const isMutating = MUTATING_METHODS.has(method);
    const isApiRoute = String(pathname || "").startsWith("/api/");

    if ((isMutating || isApiRoute) && !isAllowedOrigin(req)) {
      return {
        ok: false,
        status: 403,
        error: "Yetkisiz Origin engellendi.",
      };
    }

    if (!isMutating && PUBLIC_GET_PATHS.has(pathname)) {
      return { ok: true };
    }

    if (pathname === "/api/security") {
      return { ok: true };
    }

    if (!isMutating && !isApiRoute) {
      return { ok: true };
    }

    if (!state.lanLockEnabled) {
      return { ok: true };
    }

    if (isLocalRequest(req) && !state.requireLocalhostAuth) {
      return { ok: true };
    }

    if (isRateLimited(req)) {
      const retryAfterSec = getRetryAfterSeconds(req);
      recordIntrusionAlert(req, pathname, "rate_limited");
      return {
        ok: false,
        status: 429,
        error: "Çok fazla hatalı doğrulama denemesi. Lütfen 1 dakika bekleyin.",
        requiresPin: true,
        retryAfterSec,
        headers: { "Retry-After": String(retryAfterSec) },
      };
    }

    if (isCredentialValid(req)) {
      clearAuthFailures(req);
      return { ok: true };
    }

    recordAuthFailure(req, pathname, "invalid_credential");
    return {
      ok: false,
      status: 401,
      error: "LAN güvenlik doğrulaması gerekli.",
      requiresPin: true,
    };
  }

  async function persist() {
    if (securityFile && storage) {
      await storage.writeJsonQueued(securityFile, {
        lanLockEnabled: state.lanLockEnabled,
        pinHash: state.pinHash,
        pinSalt: state.pinSalt,
        requireLocalhostAuth: state.requireLocalhostAuth,
        // Without DPAPI the secret is never written in plaintext; tokens then reset on restart.
        tokenSecret: sealedOrUndefined(state.tokenSecret),
      });
    }
  }

  function getStatus(req) {
    return {
      ok: true,
      lanLockEnabled: state.lanLockEnabled,
      hasPin: Boolean(state.pinHash),
      requireLocalhostAuth: state.requireLocalhostAuth,
      isLocalClient: isLocalRequest(req),
      rateLimited: isRateLimited(req),
      intrusionAlertCount: intrusionAlerts.length,
    };
  }

  async function handleSecurityAction(req, body = {}) {
    const safeBody = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const action =
      typeof safeBody.action === "string" && safeBody.action.trim()
        ? safeBody.action.trim()
        : typeof safeBody.enabled === "boolean"
        ? safeBody.enabled
          ? "enable"
          : "disable"
        : "";

    if (action === "verify") {
      if (isRateLimited(req)) {
        const retryAfterSec = getRetryAfterSeconds(req);
        recordIntrusionAlert(req, "/api/security", "rate_limited_verify");
        return {
          status: 429,
          headers: { "Retry-After": String(retryAfterSec) },
          body: {
            ok: false,
            error: "Çok fazla hatalı PIN denemesi. Lütfen 1 dakika bekleyin.",
            requiresPin: true,
            retryAfterSec,
          },
        };
      }
      if (!state.pinHash) {
        return {
          status: 400,
          body: { ok: false, error: "Kayıtlı PIN yapılandırılmamış." },
        };
      }
      const candidatePin = typeof safeBody.pin === "string" ? safeBody.pin.trim() : "";
      if (!verifyPin(candidatePin)) {
        recordAuthFailure(req, "/api/security", "invalid_pin");
        return {
          status: 401,
          body: { ok: false, error: "Geçersiz PIN.", requiresPin: true },
        };
      }
      clearAuthFailures(req);
      return {
        status: 200,
        body: {
          ok: true,
          lanLockEnabled: state.lanLockEnabled,
          hasPin: true,
          requireLocalhostAuth: state.requireLocalhostAuth,
          token: issueToken(),
        },
      };
    }

    if (action !== "enable" && action !== "disable") {
      return {
        status: 400,
        body: { ok: false, error: "Geçersiz security action (enable|disable|verify)." },
      };
    }

    const canBypassAuth =
      !state.lanLockEnabled || (isLocalRequest(req) && !state.requireLocalhostAuth);

    if (!canBypassAuth && isRateLimited(req)) {
      const retryAfterSec = getRetryAfterSeconds(req);
      recordIntrusionAlert(req, "/api/security", `rate_limited_${action}`);
      return {
        status: 429,
        headers: { "Retry-After": String(retryAfterSec) },
        body: {
          ok: false,
          error: "Çok fazla hatalı doğrulama denemesi. Lütfen 1 dakika bekleyin.",
          requiresPin: true,
          retryAfterSec,
        },
      };
    }

    const suppliedCurrentPin =
      typeof safeBody.currentPin === "string" ? safeBody.currentPin.trim() : "";
    const hasValidAuth =
      canBypassAuth ||
      isCredentialValid(req) ||
      (Boolean(suppliedCurrentPin) && verifyPin(suppliedCurrentPin));

    if (!hasValidAuth) {
      const hasSuppliedCred = Boolean(extractCredential(req) || suppliedCurrentPin);
      recordAuthFailure(
        req,
        "/api/security",
        hasSuppliedCred ? `invalid_${action}_credential` : `missing_${action}_credential`
      );
      return {
        status: 401,
        body: {
          ok: false,
          error: "Güvenlik ayarını değiştirmek için geçerli PIN veya token gerekli.",
          requiresPin: true,
        },
      };
    }

    if (!canBypassAuth) {
      clearAuthFailures(req);
    }

    if (action === "enable") {
      const nextPin = typeof safeBody.pin === "string" ? safeBody.pin.trim() : "";
      if (!nextPin && !state.pinHash) {
        return {
          status: 400,
          body: { ok: false, error: "PIN en az 4 karakter olmalıdır." },
        };
      }
      if (nextPin) {
        if (nextPin.length < 4 || nextPin.length > 64) {
          return {
            status: 400,
            body: { ok: false, error: "PIN 4 ile 64 karakter arasında olmalıdır." },
          };
        }
        const hadExistingPin = Boolean(state.pinHash);
        state.pinSalt = crypto.randomBytes(16).toString("hex");
        state.pinHash = hashPin(nextPin, state.pinSalt);
        if (hadExistingPin) {
          state.tokenSecret = crypto.randomBytes(32).toString("hex");
        }
      }
      state.lanLockEnabled = true;
      if (typeof safeBody.requireLocalhostAuth === "boolean") {
        state.requireLocalhostAuth = safeBody.requireLocalhostAuth;
      }
      await persist();
      return {
        status: 200,
        body: {
          ok: true,
          lanLockEnabled: state.lanLockEnabled,
          hasPin: Boolean(state.pinHash),
          requireLocalhostAuth: state.requireLocalhostAuth,
          token: issueToken(),
        },
      };
    }

    // disable
    state.lanLockEnabled = false;
    state.tokenSecret = crypto.randomBytes(32).toString("hex");
    if (typeof safeBody.requireLocalhostAuth === "boolean") {
      state.requireLocalhostAuth = safeBody.requireLocalhostAuth;
    }
    await persist();
    return {
      status: 200,
      body: {
        ok: true,
        lanLockEnabled: state.lanLockEnabled,
        hasPin: Boolean(state.pinHash),
        requireLocalhostAuth: state.requireLocalhostAuth,
      },
    };
  }

  return {
    isLocalRequest,
    isAllowedOrigin,
    authorizeRequest,
    getStatus,
    handleSecurityAction,
    verifyPin,
    verifyToken,
    issueToken,
    isRateLimited,
    getRetryAfterSeconds,
    getIntrusionAlerts: () => [...intrusionAlerts],
  };
}

module.exports = {
  createSecurityGuard,
  isLocalRequest,
  isAllowedOrigin,
  PUBLIC_GET_PATHS,
};
