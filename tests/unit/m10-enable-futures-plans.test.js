"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { buildRuntimePlans, main } = require("../../scripts/enable-futures-plans");
const { createTraderService } = require("../../src/services/trader-service");
const storage = require("../../src/core/storage");

describe("owner-enabled futures plans", () => {
  it("enables only futures coins, never below 2x so orders go to the futures wallet", () => {
    const doc = buildRuntimePlans({
      coins: {
        AUSDT: { market: "futures-um", trade: false, leverage: 1, candidate: { leverage: 1, stopLossPct: 2 } },
        BUSDT: { market: "futures-um", trade: false, leverage: 1, candidate: { leverage: 3, stopLossPct: 1.8 } },
        CTRY: { market: "spot", trade: false, leverage: 1 },
      },
    });
    assert.deepEqual(Object.keys(doc.coins), ["AUSDT", "BUSDT"]);
    assert.equal(doc.coins.AUSDT.leverage, 2);
    assert.equal(doc.coins.BUSDT.leverage, 3);
    assert.ok(Object.values(doc.coins).every((c) => c.trade && c.stopBeforeLiquidation && c.market === "futures-um"));
  });

  it("--leverage raises leverage but keeps one stopped trade inside the daily loss budget", () => {
    const { CoinRiskPlanner } = require("../../src/services/coin-risk-planner");
    const bundled = CoinRiskPlanner.readPlans(require("path").join(__dirname, "..", "..", "src", "services", "coin-risk-plans.json"));
    const doc = buildRuntimePlans(bundled, 3);
    for (const [sym, p] of Object.entries(doc.coins)) {
      assert.ok(p.leverage >= 3, sym);
      const gate = CoinRiskPlanner.assessEntry({
        price: 100, leverage: p.leverage, marginFraction: p.marginFraction, stopPct: p.stopLossPct,
        equity: 100, openPositions: 0, nowMs: Date.now(), dayGrossLoss: 0, dayStartEquity: 100,
      });
      assert.equal(gate.ok, true, sym + " " + gate.code);
    }
    assert.equal(buildRuntimePlans(bundled, 99).coins.SOLUSDT.leverage, 20);
  });

  it("writes the runtime file Argus reads, and --off removes it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-plans-"));
    const log = console.log;
    console.log = () => {};
    try {
      main([], { ARGUS_DATA_DIR: dir });
      const trader = createTraderService({ dataDir: dir, storage, eventBus: { broadcast() {} }, speechQueue: null,
        addAutopilotLog() {} });
      assert.equal(trader.getStatus().tradableCoins, 14);
      main(["--off"], { ARGUS_DATA_DIR: dir });
      assert.equal(fs.existsSync(path.join(dir, "coin-risk-plans.json")), false);
    } finally {
      console.log = log;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
