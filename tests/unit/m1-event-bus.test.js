const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const eventBusSingleton = require("../../src/core/event-bus");

const { ArgusEventBus } = eventBusSingleton;

function createMockReq(headers = {}) {
  const req = new EventEmitter();
  req.headers = headers;
  return req;
}

function createMockRes(options = {}) {
  const res = new EventEmitter();
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writableLength = options.writableLength || 0;
  res.written = [];
  res.headStatus = null;
  res.headHeaders = null;

  res.writeHead = (status, headers) => {
    res.headStatus = status;
    res.headHeaders = headers;
    res.headersSent = true;
  };

  res.write = (chunk) => {
    if (options.throwOnWrite) {
      throw new Error("Simulated socket write failure");
    }
    res.written.push(chunk);
    if (typeof options.onWrite === "function") {
      return options.onWrite(chunk, res);
    }
    return options.backpressure ? false : true;
  };

  res.end = () => {
    res.writableEnded = true;
  };

  res.destroy = () => {
    res.destroyed = true;
  };

  return res;
}

describe("F2: ArgusEventBus", () => {
  it("exports singleton instance and ArgusEventBus constructor", () => {
    assert.equal(typeof eventBusSingleton.addSseClient, "function");
    assert.equal(typeof eventBusSingleton.broadcast, "function");
    assert.equal(typeof ArgusEventBus, "function");
    const bus = new ArgusEventBus();
    assert.ok(bus instanceof ArgusEventBus);
    assert.notEqual(bus, eventBusSingleton);
    assert.ok(bus.sseClients instanceof Map);
  });

  it("emits retry: 5000 before connected event and stores keepAlive timer in Map", () => {
    const bus = new ArgusEventBus({ keepAliveMs: 60000 });
    const req = createMockReq({ host: "localhost:4545" });
    const res = createMockRes();

    const ok = bus.addSseClient(req, res);
    assert.equal(ok, true);
    assert.equal(res.headStatus, 200);
    assert.equal(res.headHeaders["Content-Type"], "text/event-stream; charset=utf-8");
    assert.equal(res.headHeaders["Access-Control-Allow-Origin"], undefined);

    assert.equal(res.written[0], "retry: 5000\n\n");
    assert.match(res.written[1], /^event: connected\ndata: /);
    assert.equal(bus.sseClients.size, 1);
    assert.ok(bus.sseClients.get(res));

    bus.closeAllClients();
    assert.equal(bus.sseClients.size, 0);
  });

  it("reflects Origin only when it matches Host and omits ACAO for foreign origins", () => {
    const bus = new ArgusEventBus({ keepAliveMs: 60000 });

    const reqSame = createMockReq({
      host: "192.168.1.10:4545",
      origin: "http://192.168.1.10:4545",
    });
    const resSame = createMockRes();
    bus.addSseClient(reqSame, resSame);
    assert.equal(resSame.headHeaders["Access-Control-Allow-Origin"], "http://192.168.1.10:4545");

    const reqForeign = createMockReq({
      host: "localhost:4545",
      origin: "https://evil.example",
    });
    const resForeign = createMockRes();
    bus.addSseClient(reqForeign, resForeign);
    assert.equal(resForeign.headHeaders["Access-Control-Allow-Origin"], undefined);

    bus.closeAllClients();
  });

  it("clears keepAlive timer and destroys failing client on broadcast without breaking healthy clients", () => {
    let pingWrites = 0;
    const bus = new ArgusEventBus({ keepAliveMs: 15 });

    const failingRes = createMockRes({
      onWrite: () => {
        if (failingRes.written.length > 2) {
          pingWrites++;
          throw new Error("EPIPE");
        }
        return true;
      },
    });
    const healthyRes = createMockRes();

    bus.addSseClient(createMockReq(), failingRes);
    bus.addSseClient(createMockReq(), healthyRes);
    assert.equal(bus.getStats().activeSseClients, 2);

    bus.broadcast("notes_updated", { notes: [{ id: "1", text: "ok" }] });

    assert.equal(failingRes.destroyed, true);
    assert.equal(bus.getStats().activeSseClients, 1);
    assert.equal(bus.sseClients.has(failingRes), false);
    assert.equal(pingWrites, 1);
    assert.match(healthyRes.written.at(-1), /^event: notes_updated\ndata: /);

    bus.closeAllClients();
    assert.equal(bus.getStats().activeSseClients, 0);
  });

  it("cleans up idempotently on res.error, res.close, and req.close", () => {
    const bus = new ArgusEventBus({ keepAliveMs: 60000 });

    const req1 = createMockReq();
    const res1 = createMockRes();
    bus.addSseClient(req1, res1);
    res1.emit("error", new Error("ECONNRESET"));
    res1.emit("close");
    req1.emit("close");
    assert.equal(bus.sseClients.size, 0);
    assert.equal(res1.destroyed, true);

    const req2 = createMockReq();
    const res2 = createMockRes();
    bus.addSseClient(req2, res2);
    req2.emit("close");
    assert.equal(bus.sseClients.size, 0);
    assert.equal(res2.writableEnded, true);
  });

  it("handles backpressure and tears down stalled sockets exceeding buffer cap", () => {
    const bus = new ArgusEventBus({ keepAliveMs: 60000, maxBufferBytes: 100 });

    let stall = true;
    const res = createMockRes({
      onWrite: () => {
        if (stall) return false;
        return true;
      },
    });

    bus.addSseClient(createMockReq(), res);
    // handshake had okRetry === false so client is already marked draining
    bus.broadcast("tick", { n: 1 });
    assert.equal(bus.getStats().droppedWrites, 1);
    assert.equal(bus.sseClients.size, 1);

    // Clear backpressure via drain
    stall = false;
    res.emit("drain");
    bus.broadcast("tick", { n: 2 });
    assert.match(res.written.at(-1), /"n":2/);

    // Exceed maxBufferBytes -> socket destroyed
    stall = true;
    res.writableLength = 250;
    bus.broadcast("tick", { n: 3 });
    assert.equal(res.destroyed, true);
    assert.equal(bus.sseClients.size, 0);
  });

  it("guards JSON.stringify against circular objects, BigInt, Error, and throwing toJSON", () => {
    const bus = new ArgusEventBus({ keepAliveMs: 60000 });
    const res = createMockRes();
    bus.addSseClient(createMockReq(), res);

    const circular = { name: "loop", count: 42n, err: new Error("boom") };
    circular.self = circular;

    assert.doesNotThrow(() => bus.broadcast("test_circular", circular));
    assert.match(res.written.at(-1), /"\[Circular\]"/);
    assert.match(res.written.at(-1), /"42"/);
    assert.match(res.written.at(-1), /"boom"/);

    const badToJson = {
      toJSON() {
        throw new Error("cannot serialize");
      },
    };
    assert.doesNotThrow(() => bus.broadcast("test_bad", badToJson));
    assert.match(res.written.at(-1), /serializationError/);

    bus.shutdown();
    assert.equal(bus.getStats().activeSseClients, 0);
    assert.equal(res.writableEnded, true);
  });
});
