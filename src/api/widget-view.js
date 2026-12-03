"use strict";

const WIDGET_HTML = `<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>TEPEGÖZ Kâr</title>
<style>
  :root {
    --bg: #0f141b;
    --panel: #131a24;
    --border: #223041;
    --ink: #eef4fb;
    --muted: #8b9bb0;
    --green: #38d989;
    --red: #ff6b6b;
    --amber: #f5b942;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: var(--bg);
    color: var(--ink);
    font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
    min-height: 100vh;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: 8px;
  }
  .card {
    width: 100%;
    max-width: 340px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  }
  .bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 12px;
    background: #0c1117;
    border-bottom: 1px solid #1c2735;
    font-size: 12px;
    font-weight: 600;
  }
  .brand { display: flex; align-items: center; gap: 7px; }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--green);
    box-shadow: 0 0 8px rgba(56, 217, 137, 0.7);
  }
  .dot.offline { background: var(--red); box-shadow: none; }
  .dot.halted { background: var(--amber); box-shadow: 0 0 8px rgba(245, 185, 66, 0.7); }
  .actions { display: flex; gap: 6px; }
  .btn {
    background: transparent;
    border: 1px solid #263447;
    color: var(--muted);
    border-radius: 4px;
    padding: 1px 7px;
    font-size: 11px;
    cursor: pointer;
  }
  .btn:hover { color: var(--ink); border-color: #466080; }
  .body { padding: 12px; display: flex; flex-direction: column; gap: 6px; }
  .equity { font-size: 26px; font-weight: 700; letter-spacing: -0.3px; }
  .sub { font-size: 12px; color: var(--muted); }
  .risk-badge {
    display: none;
    align-items: center;
    gap: 5px;
    align-self: flex-start;
    padding: 2px 7px;
    border-radius: 4px;
    border: 1px solid rgba(255, 107, 107, 0.55);
    background: rgba(255, 107, 107, 0.16);
    color: var(--amber);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.35px;
  }
  .risk-badge.active { display: inline-flex; }
  .today { font-size: 15px; font-weight: 700; margin-top: 4px; }
  .pos { color: var(--green); }
  .neg { color: var(--red); }
  .neu { color: var(--muted); }
  .breakdown { font-size: 12px; }
  .counts { font-size: 12px; color: var(--amber); margin-bottom: 4px; }
  .vault {
    display: none;
    font-size: 11px;
    color: var(--green);
    opacity: 0.92;
    margin-bottom: 4px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .vault.visible { display: block; }
  .positions {
    border-top: 1px solid #1e2a38;
    padding-top: 8px;
    margin-top: 4px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
    font-size: 12px;
  }
  .pos-row {
    display: grid;
    grid-template-columns: 1.35fr 0.65fr 0.9fr 0.9fr;
    gap: 4px;
    align-items: center;
  }
  .pos-row .r { text-align: right; }
  .foot {
    margin-top: 6px;
    padding-top: 6px;
    border-top: 1px solid #1a2431;
    font-size: 11px;
    color: var(--muted);
  }
  .collapsed .details { display: none; }
</style>
</head>
<body>
<div class="card" id="card">
  <div class="bar">
    <div class="brand">
      <span class="dot" id="dot"></span>
      <span>TEPEGÖZ Kâr</span>
    </div>
    <div class="actions">
      <button class="btn" id="btnRefresh" type="button" title="Yenile">↻</button>
      <button class="btn" id="btnCompact" type="button" title="Küçült">—</button>
    </div>
  </div>
  <div class="body">
    <div class="equity" id="equity">Kasa --</div>
    <div class="sub" id="peak">Zirve -- • Düşüş %0.00</div>
    <div class="risk-badge" id="riskBadge" role="status" aria-live="polite"></div>
    <div class="details">
      <div class="today neu" id="today">Bugün: $0.000</div>
      <div class="breakdown sub" id="breakdown">Gerçekleşen $0.000 • Açık $0.000</div>
      <div class="counts" id="counts">Kapanan 0 • kazanan 0</div>
      <div class="vault" id="vault" title="Kasa Kilidi (Vault)"></div>
      <div class="positions" id="positions">
        <div class="sub">Açık pozisyon yok</div>
      </div>
      <div class="foot" id="foot">Veri --:--:-- • yenileme --:--:-- • bağlanıyor</div>
    </div>
  </div>
</div>
<script>
(function () {
  const card = document.getElementById("card");
  const dot = document.getElementById("dot");
  const elEquity = document.getElementById("equity");
  const elPeak = document.getElementById("peak");
  const elRiskBadge = document.getElementById("riskBadge");
  const elToday = document.getElementById("today");
  const elBreakdown = document.getElementById("breakdown");
  const elCounts = document.getElementById("counts");
  const elVault = document.getElementById("vault");
  const elPositions = document.getElementById("positions");
  const elFoot = document.getElementById("foot");
  const btnRefresh = document.getElementById("btnRefresh");
  const btnCompact = document.getElementById("btnCompact");

  function fmtSigned(val, sym, digits) {
    const n = Number(val) || 0;
    const sign = n > 0 ? "+" : n < 0 ? "-" : "";
    return sign + sym + Math.abs(n).toFixed(digits);
  }
  function fmtPct(val) {
    const n = Number(val) || 0;
    const sign = n > 0 ? "+" : n < 0 ? "-" : "";
    return sign + Math.abs(n).toFixed(2) + "%";
  }
  function clsFor(val) {
    const n = Number(val) || 0;
    return n > 0 ? "pos" : n < 0 ? "neg" : "neu";
  }
  function render(d) {
    const sym = d.currencySymbol || "$";
    const riskHaltActive = Boolean(
      d.riskHaltActive === true ||
      (d.riskHaltActive === undefined && Number(d.riskHaltUntil) > Date.now())
    );
    dot.className = riskHaltActive ? "dot halted" : "dot";
    elEquity.textContent = "Kasa " + sym + Number(d.equity || 0).toFixed(2);
    elPeak.textContent =
      "Zirve " + sym + Number(d.peakEquity || 0).toFixed(2) +
      " • Düşüş %" + Number(d.drawdownPct || 0).toFixed(2);

    if (riskHaltActive) {
      elRiskBadge.className = "risk-badge active";
      elRiskBadge.textContent = "RİSK KİLİDİ AKTİF";
      if (Number(d.riskHaltUntil) > 0) {
        elRiskBadge.title = "Risk kilidi bitiş: " + new Date(Number(d.riskHaltUntil)).toLocaleTimeString("tr-TR");
      } else {
        elRiskBadge.title = "Günlük risk limiti devrede";
      }
    } else {
      elRiskBadge.className = "risk-badge";
      elRiskBadge.textContent = "";
      elRiskBadge.title = "";
    }

    elToday.className = "today " + clsFor(d.todayPnl);
    elToday.textContent = "Bugün: " + fmtSigned(d.todayPnl, sym, 3);
    elBreakdown.textContent =
      "Gerçekleşen " + fmtSigned(d.realizedPnl, sym, 3) +
      " • Açık " + fmtSigned(d.unrealizedPnl, sym, 3);
    elCounts.textContent =
      "Kapanan " + Number(d.closedCount || 0) +
      " • kazanan " + Number(d.winningCount || 0);

    const pv = d.profitVault && typeof d.profitVault === "object" ? d.profitVault : {};
    const lockedVal = Number(
      pv.lockedProfitUsd ?? pv.vaultBalance ?? pv.lockedProfitTry ?? 0
    ) || 0;
    const sweepCount = Math.max(0, Math.trunc(Number(pv.sweepCount ?? pv.totalRealizedCount ?? 0) || 0));
    if (lockedVal > 0) {
      elVault.className = "vault visible";
      elVault.textContent =
        "Kilitli Kâr: " + fmtSigned(lockedVal, sym, 2) +
        (sweepCount > 0 ? " • " + sweepCount + " kilit" : "");
    } else {
      elVault.className = "vault";
      elVault.textContent = "";
    }

    elPositions.replaceChildren();
    const list = Array.isArray(d.positions) ? d.positions : [];
    if (list.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sub";
      empty.textContent = "Açık pozisyon yok";
      elPositions.appendChild(empty);
    } else {
      for (const p of list.slice(0, 8)) {
        const row = document.createElement("div");
        row.className = "pos-row";
        const c1 = document.createElement("span");
        c1.textContent = String(p.symbol || "");
        const c2 = document.createElement("span");
        c2.className = "neu";
        c2.textContent = String(p.badge || "L");
        const c3 = document.createElement("span");
        c3.className = "r " + clsFor(p.pnlUsd);
        c3.textContent = fmtSigned(p.pnlUsd, sym, 2);
        const c4 = document.createElement("span");
        c4.className = "r " + clsFor(p.pnlPct);
        c4.textContent = fmtPct(p.pnlPct);
        row.append(c1, c2, c3, c4);
        elPositions.appendChild(row);
      }
    }
    elFoot.textContent =
      "Veri " + (d.dataTime || "--:--:--") +
      " • yenileme " + (d.refreshedAt || "--:--:--") +
      " • " + (d.priceSource || "canlı fiyat");
  }

  async function refresh() {
    try {
      const headers = {};
      const savedToken = localStorage.getItem("argus_lan_token") || "";
      if (savedToken) headers["X-Argus-Token"] = savedToken;
      const res = await fetch("/api/trader/widget", { headers, cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      render(data);
    } catch (err) {
      dot.className = "dot offline";
      elFoot.textContent = "Bağlantı bekleniyor (" + (err && err.message ? err.message : "hata") + ")";
    }
  }

  btnRefresh.addEventListener("click", refresh);
  btnCompact.addEventListener("click", function () {
    card.classList.toggle("collapsed");
  });

  refresh();
  setInterval(refresh, 5000);
})();
</script>
</body>
</html>`;

module.exports = { WIDGET_HTML };
