const COINS = ["BTC", "ETH"];
const STORAGE_KEY = "tradingPracticeApp.v1";
const POLL_MS = 8000;
const RESYNC_EVERY_N_POLLS = 8; // ~64s: full refetch of the active chart to correct any drift
const MAX_VISIBLE_CANDLES = 70;

const TF_CONFIG = {
  "15m": { granularity: 900, label: "15分" },
  "1h": { granularity: 3600, label: "1小時" },
  "4h": { base: "1h", factor: 4, label: "4小時" },
  "1d": { granularity: 86400, label: "日線" },
};

const defaultState = () => ({
  capital: 10000,
  equity: 10000,
  equityPeak: 10000,
  equityCurve: [{ t: Date.now(), equity: 10000 }],
  open: null,
  history: [],
  selectedCoin: "BTC",
  selectedTimeframe: "1h",
  selectedDir: 1,
  selectedRiskPct: 0.01,
});

let state = load();
let prices = { BTC: null, ETH: null };
let candleCache = { BTC: {}, ETH: {} };
let pollCount = 0;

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

function tfGranularitySec(tfKey) {
  const cfg = TF_CONFIG[tfKey];
  return cfg.granularity || TF_CONFIG[cfg.base].granularity * cfg.factor;
}

async function fetchPrice(coin) {
  const res = await fetch(`https://api.exchange.coinbase.com/products/${coin}-USD/ticker`, { cache: "no-store" });
  if (!res.ok) throw new Error("fetch failed");
  const data = await res.json();
  return Number(data.price);
}

async function fetchCandlesRaw(coin, granularitySec) {
  const res = await fetch(
    `https://api.exchange.coinbase.com/products/${coin}-USD/candles?granularity=${granularitySec}`,
    { cache: "no-store" }
  );
  if (!res.ok) throw new Error("candles fetch failed");
  const raw = await res.json();
  return raw
    .map(([t, l, h, o, c]) => ({ t: t * 1000, o, h, l, c }))
    .sort((a, b) => a.t - b.t);
}

function aggregateCandles(baseCandles, baseGranularitySec, factor) {
  const bucketMs = baseGranularitySec * factor * 1000;
  const buckets = new Map();
  for (const c of baseCandles) {
    const b = Math.floor(c.t / bucketMs);
    if (!buckets.has(b)) buckets.set(b, { t: b * bucketMs, o: c.o, h: c.h, l: c.l, c: c.c });
    else {
      const z = buckets.get(b);
      z.h = Math.max(z.h, c.h);
      z.l = Math.min(z.l, c.l);
      z.c = c.c;
    }
  }
  return [...buckets.keys()].sort((a, b) => a - b).map((k) => buckets.get(k));
}

async function loadCandles(coin, tfKey) {
  const cfg = TF_CONFIG[tfKey];
  candleCache[coin] ??= {};
  try {
    if (cfg.base) {
      const base = await fetchCandlesRaw(coin, TF_CONFIG[cfg.base].granularity);
      candleCache[coin][tfKey] = aggregateCandles(base, TF_CONFIG[cfg.base].granularity, cfg.factor);
    } else {
      candleCache[coin][tfKey] = await fetchCandlesRaw(coin, cfg.granularity);
    }
  } catch {
    // 保留舊快取,下次輪詢再試
  }
}

function updateLiveCandle(coin, tfKey, price, nowMs) {
  const arr = candleCache[coin]?.[tfKey];
  if (!arr || arr.length === 0) return;
  const bucketMs = tfGranularitySec(tfKey) * 1000;
  const bucketStart = Math.floor(nowMs / bucketMs) * bucketMs;
  const last = arr[arr.length - 1];
  if (last.t === bucketStart) {
    last.h = Math.max(last.h, price);
    last.l = Math.min(last.l, price);
    last.c = price;
  } else if (bucketStart > last.t) {
    arr.push({ t: bucketStart, o: price, h: price, l: price, c: price });
    if (arr.length > 320) arr.shift();
  }
}

async function pollPrices() {
  pollCount++;
  for (const coin of COINS) {
    try {
      const p = await fetchPrice(coin);
      prices[coin] = p;
      updateLiveCandle(coin, state.selectedTimeframe, p, Date.now());
    } catch (e) {
      document.getElementById("priceMeta").textContent = "價格更新失敗,稍後重試";
    }
  }
  if (pollCount % RESYNC_EVERY_N_POLLS === 0) {
    await loadCandles(state.selectedCoin, state.selectedTimeframe);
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

let lastChartLayout = null; // 記錄上次畫圖的座標換算,供十字準星使用

function drawCandleChart() {
  const canvas = document.getElementById("candleChart");
  const ctx = canvas.getContext("2d");
  const w = canvas.clientWidth || 300;
  const h = 220;
  canvas.width = w * devicePixelRatio;
  canvas.height = h * devicePixelRatio;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.scale(devicePixelRatio, devicePixelRatio);
  ctx.clearRect(0, 0, w, h);

  const all = candleCache[state.selectedCoin]?.[state.selectedTimeframe] || [];
  const data = all.slice(-MAX_VISIBLE_CANDLES);
  if (data.length < 2) {
    lastChartLayout = null;
    return;
  }

  const pos = state.open && state.open.coin === state.selectedCoin ? state.open : null;
  let lo = Math.min(...data.map((d) => d.l));
  let hi = Math.max(...data.map((d) => d.h));
  if (pos) {
    lo = Math.min(lo, pos.stop, pos.target, pos.entry);
    hi = Math.max(hi, pos.stop, pos.target, pos.entry);
  }
  const padTop = 14, padBottom = 6;
  const range = hi - lo || hi * 0.01 || 1;
  const priceToY = (p) => padTop + (1 - (p - lo) / range) * (h - padTop - padBottom);

  const step = w / data.length;
  const bodyW = Math.max(1.5, step * 0.6);
  const cardBg = getComputedStyle(document.documentElement).getPropertyValue("--card").trim() || "#141a22";
  const green = getComputedStyle(document.documentElement).getPropertyValue("--green").trim() || "#008300";
  const red = getComputedStyle(document.documentElement).getPropertyValue("--red").trim() || "#e34948";

  data.forEach((d, i) => {
    const x = i * step + step / 2;
    const isUp = d.c >= d.o;
    const color = isUp ? green : red;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, priceToY(d.h));
    ctx.lineTo(x, priceToY(d.l));
    ctx.stroke();

    const yOpen = priceToY(d.o);
    const yClose = priceToY(d.c);
    const top = Math.min(yOpen, yClose);
    const bodyH = Math.max(Math.abs(yClose - yOpen), 1.5);
    if (isUp) {
      // 上漲:空心(只有邊框)——次要區分方式,不只靠顏色分辨漲跌
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.4;
      ctx.fillStyle = cardBg;
      ctx.fillRect(x - bodyW / 2, top, bodyW, bodyH);
      ctx.strokeRect(x - bodyW / 2, top, bodyW, bodyH);
    } else {
      // 下跌:實心
      ctx.fillStyle = color;
      ctx.fillRect(x - bodyW / 2, top, bodyW, bodyH);
    }
  });

  const drawLevelLine = (price, color, label) => {
    const y = priceToY(price);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = color;
    ctx.font = "10px -apple-system, sans-serif";
    ctx.textAlign = "right";
    ctx.fillText(label, w - 2, y - 2);
  };

  if (pos) {
    drawLevelLine(pos.entry, "#8b97a7", `進場 ${fmtPrice(pos.entry)}`);
    drawLevelLine(pos.stop, red, `止損 ${fmtPrice(pos.stop)}`);
    drawLevelLine(pos.target, green, `止盈 ${fmtPrice(pos.target)}`);
  }

  lastChartLayout = { data, step, priceToY, lo, hi, w, h };
}

function updateCrosshair(clientX, canvasRect) {
  const box = document.getElementById("crosshairBox");
  if (!lastChartLayout) { box.hidden = true; return; }
  const { data, step } = lastChartLayout;
  const x = clientX - canvasRect.left;
  let idx = Math.floor(x / step);
  idx = Math.max(0, Math.min(data.length - 1, idx));
  const d = data[idx];
  if (!d) { box.hidden = true; return; }
  const date = new Date(d.t);
  const dateStr = `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  box.hidden = false;
  box.innerHTML =
    `${dateStr}<br>開 ${fmtPrice(d.o)}　高 ${fmtPrice(d.h)}<br>低 ${fmtPrice(d.l)}　收 ${fmtPrice(d.c)}`;
}

function bindChartInteraction() {
  const canvas = document.getElementById("candleChart");
  const box = document.getElementById("crosshairBox");
  const onMove = (clientX) => {
    const rect = canvas.getBoundingClientRect();
    updateCrosshair(clientX, rect);
  };
  canvas.addEventListener("mousemove", (e) => onMove(e.clientX));
  canvas.addEventListener("mouseleave", () => { box.hidden = true; });
  canvas.addEventListener(
    "touchstart",
    (e) => { if (e.touches[0]) onMove(e.touches[0].clientX); },
    { passive: true }
  );
  canvas.addEventListener(
    "touchmove",
    (e) => { if (e.touches[0]) onMove(e.touches[0].clientX); e.preventDefault(); },
    { passive: false }
  );
  canvas.addEventListener("touchend", () => { box.hidden = true; });
}

function drawEquityChart() {
  const canvas = document.getElementById("equityChart");
  const ctx = canvas.getContext("2d");
  const w = canvas.clientWidth || 300;
  const h = 140;
  canvas.width = w * devicePixelRatio;
  canvas.height = h * devicePixelRatio;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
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

  const green = getComputedStyle(document.documentElement).getPropertyValue("--green").trim() || "#008300";
  const red = getComputedStyle(document.documentElement).getPropertyValue("--red").trim() || "#e34948";
  const isUp = state.equity >= state.capital;
  ctx.strokeStyle = isUp ? green : red;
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
  const candles = candleCache[coin]?.[state.selectedTimeframe] || [];
  const change = document.getElementById("priceChange");
  if (candles.length >= 2) {
    const visible = candles.slice(-MAX_VISIBLE_CANDLES);
    const pct = ((visible[visible.length - 1].c - visible[0].o) / visible[0].o) * 100;
    change.textContent = (pct >= 0 ? "+" : "") + pct.toFixed(2) + "%";
    change.className = "price-change " + (pct >= 0 ? "up" : "down");
  }
  document.getElementById("priceMeta").textContent =
    `即時報價 · Coinbase · ${coin}-USD · ${TF_CONFIG[state.selectedTimeframe].label}K線 · 每${POLL_MS / 1000}秒更新`;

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
      document.getElementById("posR").style.color = curR >= 0 ? "var(--green)" : "var(--red)";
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

  drawCandleChart();
  drawEquityChart();
}

function bindEvents() {
  document.getElementById("coinTabs").addEventListener("click", async (e) => {
    const btn = e.target.closest(".coin-tab");
    if (!btn) return;
    state.selectedCoin = btn.dataset.coin;
    document.querySelectorAll(".coin-tab").forEach((b) => b.classList.toggle("active", b === btn));
    save();
    if (!candleCache[state.selectedCoin]?.[state.selectedTimeframe]) {
      await loadCandles(state.selectedCoin, state.selectedTimeframe);
    }
    render();
  });

  document.getElementById("tfTabs").addEventListener("click", async (e) => {
    const btn = e.target.closest(".tf-tab");
    if (!btn) return;
    state.selectedTimeframe = btn.dataset.tf;
    document.querySelectorAll(".tf-tab").forEach((b) => b.classList.toggle("active", b === btn));
    save();
    if (!candleCache[state.selectedCoin]?.[state.selectedTimeframe]) {
      await loadCandles(state.selectedCoin, state.selectedTimeframe);
    }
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

  bindChartInteraction();
}

async function init() {
  document.querySelectorAll(".coin-tab").forEach((b) => b.classList.toggle("active", b.dataset.coin === state.selectedCoin));
  document.querySelectorAll(".tf-tab").forEach((b) => b.classList.toggle("active", b.dataset.tf === state.selectedTimeframe));
  document.querySelectorAll(".dir-btn").forEach((b) => b.classList.toggle("active", Number(b.dataset.dir) === state.selectedDir));
  document.querySelectorAll("#riskOptions button").forEach((b) => b.classList.toggle("active", Number(b.dataset.risk) === state.selectedRiskPct));

  bindEvents();
  await Promise.all([pollPrices(), loadCandles(state.selectedCoin, state.selectedTimeframe)]);
  render();
  setInterval(pollPrices, POLL_MS);

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
}

init();
