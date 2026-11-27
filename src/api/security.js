const crypto = require("crypto");

const LOCAL_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const MUTATING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);
const PUBLIC_GET_PATHS = new Set(["/", "/mobile", "/desktop", "/manifest.json", "/sw.js", "/icon.svg", "/api/security"]);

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
  const state = {
    lanLockEnabled: Boolean(saved?.lanLockEnabled),
    pinHash: typeof saved?.pinHash === "string" ? saved.pinHash : null,
    pinSalt: typeof saved?.pinSalt === "string" ? saved.pinSalt : null,
    requireLocalhostAuth: Boolean(saved?.requireLocalhostAuth),
    tokenSecret:
      typeof saved?.tokenSecret === "string" && saved.tokenSecret.length >= 32
        ? saved.tokenSecret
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

    if (isCredentialValid(req)) {
      return { ok: true };
    }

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
        tokenSecret: state.tokenSecret,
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
    };
  }

  async function handleSecurityAction(req, body = {}) {
    const action =
      typeof body.action === "string" && body.action.trim()
        ? body.action.trim()
        : typeof body.enabled === "boolean"
        ? body.enabled
          ? "enable"
          : "disable"
        : "";

    if (action === "verify") {
      if (!state.pinHash) {
        return {
          status: 400,
          body: { ok: false, error: "Kayıtlı PIN yapılandırılmamış." },
        };
      }
      const candidatePin = typeof body.pin === "string" ? body.pin.trim() : "";
      if (!verifyPin(candidatePin)) {
        return {
          status: 401,
          body: { ok: false, error: "Geçersiz PIN.", requiresPin: true },
        };
      }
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
    const hasValidAuth =
      canBypassAuth ||
      isCredentialValid(req) ||
      (typeof body.currentPin === "string" && verifyPin(body.currentPin.trim()));

    if (!hasValidAuth) {
      return {
        status: 401,
        body: {
          ok: false,
          error: "Güvenlik ayarını değiştirmek için geçerli PIN veya token gerekli.",
          requiresPin: true,
        },
      };
    }

    if (action === "enable") {
      const nextPin = typeof body.pin === "string" ? body.pin.trim() : "";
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
        state.pinSalt = crypto.randomBytes(16).toString("hex");
        state.pinHash = hashPin(nextPin, state.pinSalt);
      }
      state.lanLockEnabled = true;
      if (typeof body.requireLocalhostAuth === "boolean") {
        state.requireLocalhostAuth = body.requireLocalhostAuth;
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
    if (typeof body.requireLocalhostAuth === "boolean") {
      state.requireLocalhostAuth = body.requireLocalhostAuth;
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
  };
}

module.exports = {
  createSecurityGuard,
  isLocalRequest,
  isAllowedOrigin,
  PUBLIC_GET_PATHS,
};
