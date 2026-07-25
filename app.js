const COINS = ["BTC", "ETH"];
const STORAGE_KEY = "tradingPracticeApp.v1";
const POLL_MS = 8000;
const SPARK_LEN = 60;

const defaultState = () => ({
  capital: 10000,
  equity: 10000,
  equityPeak: 10000,
  equityCurve: [{ t: Date.now(), equity: 10000 }],
  open: null,
  history: [],
  selectedCoin: "BTC",
  selectedDir: 1,
  selectedRiskPct: 0.01,
});

let state = load();
let prices = { BTC: null, ETH: null };
let priceHistory = { BTC: [], ETH: [] };
let selectedRMultiple = null;

function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw);
    return { ...defaultState(), ...parsed };
  } catch {
    return defaultState();
  }
}

function save() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function fmtUsd(n) {
  return "$" + n.toLocaleString("en-US", { maximumFractionDigits: n < 10 ? 4 : 2 });
}

function fmtPrice(n) {
  if (n >= 1000) return n.toLocaleString("en-US", { maximumFractionDigits: 1 });
  if (n >= 1) return n.toFixed(2);
  return n.toFixed(4);
}

function fmtR(r) {
  return (r >= 0 ? "+" : "") + r.toFixed(2) + "R";
}

async function fetchPrice(coin) {
  const res = await fetch(`https://api.exchange.coinbase.com/products/${coin}-USD/ticker`, { cache: "no-store" });
  if (!res.ok) throw new Error("fetch failed");
  const data = await res.json();
  return Number(data.price);
}

async function pollPrices() {
  for (const coin of COINS) {
    try {
      const p = await fetchPrice(coin);
      prices[coin] = p;
      priceHistory[coin].push(p);
      if (priceHistory[coin].length > SPARK_LEN) priceHistory[coin].shift();
    } catch (e) {
      document.getElementById("priceMeta").textContent = "價格更新失敗,稍後重試";
    }
  }
  checkOpenPosition();
  render();
}

function checkOpenPosition() {
  const pos = state.open;
  if (!pos) return;
  const p = prices[pos.coin];
  if (p == null) return;
  const hitStop = pos.dir === 1 ? p <= pos.stop : p >= pos.stop;
  const hitTarget = pos.dir === 1 ? p >= pos.target : p <= pos.target;
  if (hitStop) closePosition(pos.stop, "stop");
  else if (hitTarget) closePosition(pos.target, "target");
}

function closePosition(exitPrice, reason) {
  const pos = state.open;
  if (!pos) return;
  const netR = pos.dir === 1 ? (exitPrice - pos.entry) / pos.rDist : (pos.entry - exitPrice) / pos.rDist;
  const pnlDollar = netR * pos.riskDollar;
  state.equity += pnlDollar;
  state.equityPeak = Math.max(state.equityPeak, state.equity);
  state.equityCurve.push({ t: Date.now(), equity: state.equity });
  state.history.unshift({
    coin: pos.coin, dir: pos.dir, entry: pos.entry, exit: exitPrice,
    netR, pnlDollar, reason, closedAt: Date.now(),
  });
  state.open = null;
  save();
  render();
}

function computeOrderPreview() {
  const stopEl = document.getElementById("stopInput");
  const targetEl = document.getElementById("targetInput");
  const preview = document.getElementById("calcPreview");
  const btn = document.getElementById("openTradeBtn");
  const coin = state.selectedCoin;
  const price = prices[coin];
  const stop = Number(stopEl.value);
  const target = Number(targetEl.value);
  const dir = state.selectedDir;

  if (!price) {
    preview.textContent = "等待即時價格中...";
    btn.disabled = true;
    return;
  }
  if (!stop || stop <= 0) {
    preview.textContent = `目前${coin}價格 ${fmtPrice(price)}，請輸入止損價`;
    btn.disabled = true;
    return;
  }
  const rDist = dir === 1 ? price - stop : stop - price;
  if (rDist <= 0) {
    preview.textContent = dir === 1 ? "做多時止損價必須低於目前價格" : "做空時止損價必須高於目前價格";
    btn.disabled = true;
    return;
  }
  const riskDollar = state.equity * state.selectedRiskPct;
  const units = riskDollar / rDist;
  let targetInfo = "";
  if (target > 0) {
    const targetDist = dir === 1 ? target - price : price - target;
    const rMultiple = targetDist / rDist;
    targetInfo = ` ｜ 止盈距離約 ${rMultiple.toFixed(2)}R`;
    if ((dir === 1 && target <= price) || (dir === -1 && target >= price)) {
      targetInfo = "　⚠️止盈價方向不對";
    }
  }
  preview.innerHTML =
    `進場價約 ${fmtPrice(price)}｜風險距離 ${rDist.toFixed(rDist < 1 ? 4 : 2)}｜` +
    `風險金額 ${fmtUsd(riskDollar)}（權益 ${(state.selectedRiskPct * 100).toFixed(1)}%）｜部位 ${units.toFixed(4)} ${coin}${targetInfo}`;
  btn.disabled = false;
}

function openTrade() {
  const coin = state.selectedCoin;
  const price = prices[coin];
  const stop = Number(document.getElementById("stopInput").value);
  const target = Number(document.getElementById("targetInput").value) || null;
  const dir = state.selectedDir;
  if (!price || !stop) return;
  const rDist = dir === 1 ? price - stop : stop - price;
  if (rDist <= 0) return;
  const riskDollar = state.equity * state.selectedRiskPct;

  state.open = {
    coin, dir, entry: price, stop, rDist, riskDollar,
    target: target || (dir === 1 ? price + rDist : price - rDist),
    openedAt: Date.now(),
  };
  save();
  document.getElementById("stopInput").value = "";
  document.getElementById("targetInput").value = "";
  selectedRMultiple = null;
  render();
}

function computeStats() {
  const h = state.history;
  const n = h.length;
  const wins = h.filter((t) => t.netR > 0).length;
  const netR = h.reduce((s, t) => s + t.netR, 0);
  let peak = state.equityCurve[0].equity;
  let maxDd = 0;
  for (const pt of state.equityCurve) {
    peak = Math.max(peak, pt.equity);
    maxDd = Math.max(maxDd, (peak - pt.equity) / peak);
  }
  return { n, winRate: n ? (wins / n) * 100 : null, netR, maxDd: maxDd * 100 };
}

function drawSparkline() {
  const canvas = document.getElementById("sparkline");
  const ctx = canvas.getContext("2d");
  const w = canvas.clientWidth || 300;
  canvas.width = w * devicePixelRatio;
  canvas.height = 60 * devicePixelRatio;
  ctx.scale(devicePixelRatio, devicePixelRatio);
  ctx.clearRect(0, 0, w, 60);
  const data = priceHistory[state.selectedCoin];
  if (data.length < 2) return;
  const min = Math.min(...data);
  const max = Math.max(...data);
  const range = max - min || 1;
  const isUp = data[data.length - 1] >= data[0];
  ctx.strokeStyle = isUp ? "#22c55e" : "#ef4444";
  ctx.lineWidth = 2;
  ctx.beginPath();
  data.forEach((p, i) => {
    const x = (i / (SPARK_LEN - 1)) * w;
    const y = 55 - ((p - min) / range) * 50;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

function drawEquityChart() {
  const canvas = document.getElementById("equityChart");
  const ctx = canvas.getContext("2d");
  const w = canvas.clientWidth || 300;
  const h = 140;
  canvas.width = w * devicePixelRatio;
  canvas.height = h * devicePixelRatio;
  ctx.scale(devicePixelRatio, devicePixelRatio);
  ctx.clearRect(0, 0, w, h);
  const data = state.equityCurve;
  const min = Math.min(...data.map((d) => d.equity), state.capital);
  const max = Math.max(...data.map((d) => d.equity), state.capital);
  const range = max - min || 1;
  const pad = 10;

  const baseY = h - pad - ((state.capital - min) / range) * (h - pad * 2);
  ctx.strokeStyle = "#8b97a7";
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(0, baseY);
  ctx.lineTo(w, baseY);
  ctx.stroke();
  ctx.setLineDash([]);

  const isUp = state.equity >= state.capital;
  ctx.strokeStyle = isUp ? "#22c55e" : "#ef4444";
  ctx.lineWidth = 2;
  ctx.beginPath();
  data.forEach((d, i) => {
    const x = data.length > 1 ? (i / (data.length - 1)) * w : 0;
    const y = h - pad - ((d.equity - min) / range) * (h - pad * 2);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

function render() {
  const coin = state.selectedCoin;
  const price = prices[coin];
  document.getElementById("priceValue").textContent = price ? fmtPrice(price) : "--";
  const hist = priceHistory[coin];
  const change = document.getElementById("priceChange");
  if (hist.length >= 2) {
    const pct = ((hist[hist.length - 1] - hist[0]) / hist[0]) * 100;
    change.textContent = (pct >= 0 ? "+" : "") + pct.toFixed(2) + "%";
    change.className = "price-change " + (pct >= 0 ? "up" : "down");
  }
  document.getElementById("priceMeta").textContent = `即時報價 · Coinbase · ${coin}-USD · 每${POLL_MS / 1000}秒更新`;

  document.getElementById("equityValue").textContent = fmtUsd(state.equity);
  document.getElementById("equitySub").textContent = `起始本金 ${fmtUsd(state.capital)}（${state.equity >= state.capital ? "+" : ""}${(((state.equity - state.capital) / state.capital) * 100).toFixed(1)}%）`;

  const openCard = document.getElementById("openPositionCard");
  const orderCard = document.getElementById("orderCard");
  if (state.open) {
    openCard.hidden = false;
    orderCard.hidden = true;
    const pos = state.open;
    document.getElementById("posDir").textContent = pos.dir === 1 ? "多" : "空";
    document.getElementById("posDir").className = "pos-dir " + (pos.dir === 1 ? "long" : "short");
    document.getElementById("posCoin").textContent = pos.coin;
    document.getElementById("posEntry").textContent = fmtPrice(pos.entry);
    document.getElementById("posStop").textContent = fmtPrice(pos.stop);
    document.getElementById("posTarget").textContent = fmtPrice(pos.target);
    document.getElementById("posRiskDollar").textContent = fmtUsd(pos.riskDollar);
    const cur = prices[pos.coin];
    if (cur) {
      const curR = pos.dir === 1 ? (cur - pos.entry) / pos.rDist : (pos.entry - cur) / pos.rDist;
      document.getElementById("posR").textContent = fmtR(curR);
      document.getElementById("posR").style.color = curR >= 0 ? "#22c55e" : "#ef4444";
      document.getElementById("posDollar").textContent = fmtUsd(curR * pos.riskDollar);
    }
  } else {
    openCard.hidden = true;
    orderCard.hidden = false;
    computeOrderPreview();
  }

  const stats = computeStats();
  document.getElementById("statCount").textContent = stats.n;
  document.getElementById("statWinRate").textContent = stats.winRate == null ? "--" : stats.winRate.toFixed(1) + "%";
  document.getElementById("statNetR").textContent = fmtR(stats.netR);
  document.getElementById("statDrawdown").textContent = stats.maxDd.toFixed(1) + "%";

  const historyList = document.getElementById("historyList");
  if (state.history.length === 0) {
    historyList.innerHTML = '<div class="empty">還沒有任何交易</div>';
  } else {
    historyList.innerHTML = state.history
      .slice(0, 30)
      .map((t) => {
        const date = new Date(t.closedAt);
        const dateStr = `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
        return `<div class="history-item">
          <div class="h-left">
            <span class="h-coin">${t.coin} ${t.dir === 1 ? "多" : "空"}</span>
            <span class="h-meta">${fmtPrice(t.entry)} → ${fmtPrice(t.exit)} · ${dateStr}</span>
          </div>
          <span class="h-r ${t.netR >= 0 ? "win" : "loss"}">${fmtR(t.netR)}</span>
        </div>`;
      })
      .join("");
  }

  drawSparkline();
  drawEquityChart();
}

function bindEvents() {
  document.getElementById("coinTabs").addEventListener("click", (e) => {
    const btn = e.target.closest(".coin-tab");
    if (!btn) return;
    state.selectedCoin = btn.dataset.coin;
    document.querySelectorAll(".coin-tab").forEach((b) => b.classList.toggle("active", b === btn));
    save();
    render();
  });

  document.querySelectorAll(".dir-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedDir = Number(btn.dataset.dir);
      document.querySelectorAll(".dir-btn").forEach((b) => b.classList.toggle("active", b === btn));
      save();
      computeOrderPreview();
    });
  });

  document.getElementById("riskOptions").addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    state.selectedRiskPct = Number(btn.dataset.risk);
    document.querySelectorAll("#riskOptions button").forEach((b) => b.classList.toggle("active", b === btn));
    save();
    computeOrderPreview();
  });

  document.getElementById("rShortcuts").addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    const stop = Number(document.getElementById("stopInput").value);
    const price = prices[state.selectedCoin];
    if (!stop || !price) return;
    const dir = state.selectedDir;
    const rDist = dir === 1 ? price - stop : stop - price;
    if (rDist <= 0) return;
    const rMult = Number(btn.dataset.r);
    const target = dir === 1 ? price + rDist * rMult : price - rDist * rMult;
    document.getElementById("targetInput").value = target.toFixed(price < 1 ? 6 : 2);
    document.querySelectorAll("#rShortcuts button").forEach((b) => b.classList.toggle("active", b === btn));
    computeOrderPreview();
  });

  document.getElementById("stopInput").addEventListener("input", computeOrderPreview);
  document.getElementById("targetInput").addEventListener("input", computeOrderPreview);
  document.getElementById("openTradeBtn").addEventListener("click", openTrade);
  document.getElementById("closeNowBtn").addEventListener("click", () => {
    const pos = state.open;
    const cur = prices[pos.coin];
    if (cur) closePosition(cur, "manual");
  });
  document.getElementById("resetBtn").addEventListener("click", () => {
    if (!confirm("確定要清空所有模擬交易紀錄與權益曲線嗎？")) return;
    state = defaultState();
    save();
    render();
  });
}

async function init() {
  document.querySelector(`.coin-tab[data-coin="${state.selectedCoin}"]`)?.classList.add("active");
  document.querySelectorAll(".coin-tab").forEach((b) => b.classList.toggle("active", b.dataset.coin === state.selectedCoin));
  document.querySelectorAll(".dir-btn").forEach((b) => b.classList.toggle("active", Number(b.dataset.dir) === state.selectedDir));
  document.querySelectorAll("#riskOptions button").forEach((b) => b.classList.toggle("active", Number(b.dataset.risk) === state.selectedRiskPct));

  bindEvents();
  await pollPrices();
  render();
  setInterval(pollPrices, POLL_MS);

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
}

init();
