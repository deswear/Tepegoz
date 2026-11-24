const EventEmitter = require("events");

const KEEP_ALIVE_MS = 20000;
const MAX_SSE_BUFFER_BYTES = 512 * 1024;

function safeJsonStringify(value) {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? "null" : json;
  } catch {
    const seen = new WeakSet();
    try {
      const json = JSON.stringify(value, (_key, val) => {
        if (typeof val === "bigint") return val.toString();
        if (val instanceof Error) {
          return { name: val.name, message: val.message };
        }
        if (typeof val === "object" && val !== null) {
          if (seen.has(val)) return "[Circular]";
          seen.add(val);
        }
        return val;
      });
      return json === undefined ? "null" : json;
    } catch (err) {
      return JSON.stringify({
        ok: false,
        serializationError: err && err.message ? err.message : "Unserializable payload",
      });
    }
  }
}

function isSameHostOrigin(req) {
  const origin = req && req.headers && req.headers.origin;
  if (!origin || typeof origin !== "string") return false;
  const host = req.headers.host;
  if (!host || typeof host !== "string") return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.host === host;
  } catch {
    return false;
  }
}

function detachListener(emitter, event, fn) {
  if (!emitter || !fn) return;
  if (typeof emitter.off === "function") {
    emitter.off(event, fn);
  } else if (typeof emitter.removeListener === "function") {
    emitter.removeListener(event, fn);
  }
}

class ArgusEventBus extends EventEmitter {
  constructor(options = {}) {
    super();
    this.sseClients = new Map();
    this._clientMeta = new WeakMap();
    this._drainingClients = new WeakSet();
    this.totalBroadcasts = 0;
    this.droppedWrites = 0;
    this.keepAliveMs =
      Number.isFinite(options.keepAliveMs) && options.keepAliveMs > 0
        ? options.keepAliveMs
        : KEEP_ALIVE_MS;
    this.maxBufferBytes =
      Number.isFinite(options.maxBufferBytes) && options.maxBufferBytes > 0
        ? options.maxBufferBytes
        : MAX_SSE_BUFFER_BYTES;
  }

  _markDraining(res) {
    if (!res) return;
    if ((res.writableLength || 0) > this.maxBufferBytes) {
      this.removeSseClient(res, true);
      return;
    }
    if (this._drainingClients.has(res)) return;
    this._drainingClients.add(res);
    const meta = this._clientMeta.get(res);
    if (meta && typeof res.once === "function") {
      res.once("drain", meta.onDrain);
    }
  }

  removeSseClient(res, destroy = false) {
    if (!res) return;
    const hadClient = this.sseClients.has(res);
    const timer = this.sseClients.get(res);
    if (timer) {
      clearInterval(timer);
    }
    this.sseClients.delete(res);
    this._drainingClients.delete(res);

    const meta = this._clientMeta.get(res);
    if (meta) {
      detachListener(meta.req, "close", meta.onClose);
      detachListener(res, "close", meta.onClose);
      detachListener(res, "error", meta.onError);
      detachListener(res, "drain", meta.onDrain);
      this._clientMeta.delete(res);
    }

    if (hadClient || destroy) {
      if (destroy) {
        try {
          if (!res.destroyed && typeof res.destroy === "function") {
            res.destroy();
          }
        } catch {
          // ignore teardown errors
        }
      } else {
        try {
          if (!res.writableEnded && !res.destroyed && typeof res.end === "function") {
            res.end();
          }
        } catch {
          try {
            if (!res.destroyed && typeof res.destroy === "function") {
              res.destroy();
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  addSseClient(req, res) {
    if (!res || res.writableEnded || res.destroyed) return false;

    const onClose = () => this.removeSseClient(res, false);
    const onError = () => this.removeSseClient(res, true);
    const onDrain = () => {
      this._drainingClients.delete(res);
    };

    this._clientMeta.set(res, { req, onClose, onError, onDrain });

    if (req && typeof req.on === "function") {
      req.on("close", onClose);
    }
    if (typeof res.on === "function") {
      res.on("close", onClose);
      res.on("error", onError);
    }

    const headers = {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    };

    if (isSameHostOrigin(req)) {
      headers["Access-Control-Allow-Origin"] = req.headers.origin;
      headers.Vary = "Origin";
    }

    try {
      res.writeHead(200, headers);
      const okRetry = res.write("retry: 5000\n\n");
      const okConn = res.write(
        `event: connected\ndata: ${safeJsonStringify({ ok: true, time: Date.now() })}\n\n`
      );
      if (okRetry === false || okConn === false) {
        this._markDraining(res);
        if (res.destroyed || res.writableEnded) return false;
      }
    } catch {
      this.removeSseClient(res, true);
      return false;
    }

    if (res.destroyed || res.writableEnded) {
      this.removeSseClient(res, true);
      return false;
    }

    const keepAlive = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        this.removeSseClient(res, true);
        return;
      }
      if (this._drainingClients.has(res)) {
        if ((res.writableLength || 0) > this.maxBufferBytes) {
          this.removeSseClient(res, true);
        }
        return;
      }
      try {
        const ok = res.write(": ping\n\n");
        if (ok === false) {
          this._markDraining(res);
        }
      } catch {
        this.removeSseClient(res, true);
      }
    }, this.keepAliveMs);

    if (typeof keepAlive.unref === "function") {
      keepAlive.unref();
    }

    this.sseClients.set(res, keepAlive);
    return true;
  }

  broadcast(event, payload) {
    this.totalBroadcasts++;
    this.emit(event, payload);
    const safeEvent = String(event || "message").replace(/[\r\n]/g, "");
    const frame = `event: ${safeEvent}\ndata: ${safeJsonStringify(payload)}\n\n`;

    for (const client of Array.from(this.sseClients.keys())) {
      if (!client || client.writableEnded || client.destroyed) {
        this.removeSseClient(client, true);
        continue;
      }
      if (this._drainingClients.has(client)) {
        this.droppedWrites++;
        if ((client.writableLength || 0) > this.maxBufferBytes) {
          this.removeSseClient(client, true);
        }
        continue;
      }
      try {
        const ok = client.write(frame);
        if (ok === false) {
          this._markDraining(client);
        }
      } catch {
        this.removeSseClient(client, true);
      }
    }
  }

  closeAllClients({ destroy = false } = {}) {
    for (const client of Array.from(this.sseClients.keys())) {
      this.removeSseClient(client, destroy);
    }
  }

  shutdown() {
    this.closeAllClients({ destroy: false });
  }

  getStats() {
    return {
      activeSseClients: this.sseClients.size,
      totalBroadcasts: this.totalBroadcasts,
      droppedWrites: this.droppedWrites,
    };
  }
}

const defaultEventBus = new ArgusEventBus();
defaultEventBus.ArgusEventBus = ArgusEventBus;
defaultEventBus.safeJsonStringify = safeJsonStringify;

module.exports = defaultEventBus;
