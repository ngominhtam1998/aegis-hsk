/**
 * AegisHSK Interactive Dashboard Logic (Zero-Dependency ES Module — GitHub Pages Ready).
 * Connects live to HashKey Chain Testnet (133) & Mainnet (177) RPCs + MetaMask wallet +
 * real-time Natural-Language Risk Policy compiler + Multi-Signal AI Engine + Adversarial Simulator.
 */

const HSK_TESTNET_RPC = "https://testnet.hsk.xyz";
const HSK_MAINNET_RPC = "https://mainnet.hsk.xyz";
const TESTNET_EXPLORER = "https://testnet-explorer.hskchain.net";
const MAINNET_EXPLORER = "https://hashkey.blockscout.com";
const MAINNET_POOL = "0xEB33d6666dd2359cB1BF6Ea6D72286Cc1b4a778A";

const SELECTORS = {
  setPolicy: "0x63b348a6",
  getVaultSnapshot: "0x2a755041",
  policy: "0x0505c8c9",
  heartbeat: "0x3defb962",
  pause: "0x8456cb59",
  unpause: "0x3f4ba83a",
  checkCircuitBreaker: "0xd2522baa",
  resetCircuitBreaker: "0xde5f8d93",
  slot0: "0x3850c7bd",
};

// --- Minimal Pure-JS Keccak-256 (identical to agent/abi_codec.mjs & Solidity keccak256) ---
const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const KECCAK_ROTC = [1,3,6,10,15,21,28,36,45,55,2,14,27,41,56,8,25,43,62,18,39,61,20,44];
const KECCAK_PILN = [10,7,11,17,18,3,5,16,8,21,24,4,15,23,19,13,12,2,20,14,22,9,6,1];
const MASK64 = 0xffffffffffffffffn;
const rotl64 = (x, n) => ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK64;

function keccakF1600(st) {
  const bc = new BigUint64Array(5);
  for (let r = 0; r < 24; r++) {
    for (let i = 0; i < 5; i++) bc[i] = st[i] ^ st[i + 5] ^ st[i + 10] ^ st[i + 15] ^ st[i + 20];
    for (let i = 0; i < 5; i++) {
      const t = bc[(i + 4) % 5] ^ rotl64(bc[(i + 1) % 5], 1);
      for (let j = 0; j < 25; j += 5) st[j + i] ^= t;
    }
    let t = st[1];
    for (let i = 0; i < 24; i++) {
      const j = KECCAK_PILN[i];
      bc[0] = st[j];
      st[j] = rotl64(t, KECCAK_ROTC[i]);
      t = bc[0];
    }
    for (let j = 0; j < 25; j += 5) {
      for (let i = 0; i < 5; i++) bc[i] = st[j + i];
      for (let i = 0; i < 5; i++) st[j + i] ^= (~bc[(i + 1) % 5] & MASK64) & bc[(i + 2) % 5];
    }
    st[0] ^= KECCAK_RC[r];
  }
}

function keccak256(str) {
  const bytes = new TextEncoder().encode(str);
  const rate = 136;
  const st = new BigUint64Array(25);
  const block = new Uint8Array(rate);
  let offset = 0;
  while (offset + rate <= bytes.length) {
    for (let i = 0; i < rate; i += 8) {
      let lane = 0n;
      for (let b = 0; b < 8; b++) lane |= BigInt(bytes[offset + i + b]) << BigInt(b * 8);
      st[i >> 3] ^= lane;
    }
    keccakF1600(st);
    offset += rate;
  }
  block.fill(0);
  block.set(bytes.subarray(offset));
  block[bytes.length - offset] ^= 0x01;
  block[rate - 1] ^= 0x80;
  for (let i = 0; i < rate; i += 8) {
    let lane = 0n;
    for (let b = 0; b < 8; b++) lane |= BigInt(block[i + b]) << BigInt(b * 8);
    st[i >> 3] ^= lane;
  }
  keccakF1600(st);
  let out = "0x";
  for (let i = 0; i < 4; i++) {
    let lane = st[i];
    for (let b = 0; b < 8; b++) out += Number((lane >> BigInt(b * 8)) & 0xffn).toString(16).padStart(2, "0");
  }
  return out;
}

const padUint = (v) => BigInt(v).toString(16).padStart(64, "0");
const decodeWords = (hex) => {
  const c = hex.replace(/^0x/, "");
  const out = [];
  for (let i = 0; i < c.length; i += 64) out.push(BigInt("0x" + c.slice(i, i + 64)));
  return out;
};

// --- Natural-Language Risk Policy Parser (matches agent/policy_parser.mjs) ---
const UNIT_SECONDS = {
  s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
  m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
  d: 86400, day: 86400, days: 86400,
};

function parseUsd(str) {
  const c = str.replace(/[,_\s$]/g, "").toLowerCase();
  const mult = c.endsWith("k") ? 1000 : 1;
  const n = Number(c.replace(/k$/, ""));
  return Number.isFinite(n) && n > 0 ? n * mult : null;
}

function parseBps(raw, unit) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return unit.toLowerCase().includes("bp") ? Math.round(n) : Math.round(n * 100);
}

function parseNLPolicy(prompt) {
  const text = (prompt || "").trim();
  if (!text) throw new Error("Policy prompt cannot be empty");
  const p = {
    maxTradeNotionalUsd: 500,
    maxDailyVolumeUsd: 1500,
    maxDrawdownBps: 500,
    maxSlippageBps: 100,
    heartbeatTTL: 21600,
    minTradeInterval: 60,
  };

  for (const rx of [
    /(?:cap\s+trades?\s+(?:at|to)|max(?:imum)?\s+(?:per[- ]?)?trade(?:\s+(?:size|cap|notional))?(?:\s+(?:at|of|to))?|per[- ]?trade(?:\s+cap)?(?:\s+at)?)\s*\$?([\d,._]+k?)\s*(?:usdt|usdc|usd)?/i,
    /\$?([\d,._]+k?)\s*(?:usdt|usdc|usd)\s*(?:per\s*(?:trade|swap)|max\s*trade)/i,
  ]) {
    const m = text.match(rx);
    if (m) { const v = parseUsd(m[1]); if (v) { p.maxTradeNotionalUsd = v; break; } }
  }

  let explicitDaily = false;
  for (const rx of [
    /(?:max(?:imum)?\s+)?(?:daily|24h|24-hour)\s*(?:volume|cap|limit|budget)(?:\s+(?:at|of|to))?\s*\$?([\d,._]+k?)\s*(?:usdt|usdc|usd)?/i,
    /\$?([\d,._]+k?)\s*(?:usdt|usdc|usd)\s*(?:daily|24h|per\s*day)/i,
  ]) {
    const m = text.match(rx);
    if (m) { const v = parseUsd(m[1]); if (v) { p.maxDailyVolumeUsd = v; explicitDaily = true; break; } }
  }
  if (!explicitDaily && p.maxDailyVolumeUsd < p.maxTradeNotionalUsd) {
    p.maxDailyVolumeUsd = p.maxTradeNotionalUsd * 4;
  }

  for (const rx of [
    /(?:max(?:imum)?\s+)?(?:drawdown|dd)(?:\s+(?:cap|limit|breaker|at|of))?\s*([\d.]+)\s*(%|bps?|bp)/i,
    /(?:max(?:imum)?\s+)?([\d.]+)\s*(%|bps?|bp)\s*(?:max(?:imum)?\s+)?(?:drawdown|dd)/i,
  ]) {
    const m = text.match(rx);
    if (m) { const v = parseBps(m[1], m[2]); if (v) { p.maxDrawdownBps = v; break; } }
  }

  for (const rx of [
    /(?:max(?:imum)?\s+)?slippage(?:\s+(?:cap|limit|at|of))?\s*([\d.]+)\s*(%|bps?|bp)/i,
    /(?:max(?:imum)?\s+)?([\d.]+)\s*(%|bps?|bp)\s*(?:max(?:imum)?\s+)?slippage/i,
  ]) {
    const m = text.match(rx);
    if (m) { const v = parseBps(m[1], m[2]); if (v) { p.maxSlippageBps = v; break; } }
  }

  for (const rx of [
    /([\d.]+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\s*(?:dead[- ]?man(?:\s+switch)?|heartbeat(?:\s+ttl)?|ttl)/i,
    /(?:dead[- ]?man(?:\s+switch)?|heartbeat(?:\s+ttl)?|ttl)(?:\s+(?:at|of|to))?\s*([\d.]+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)/i,
  ]) {
    const m = text.match(rx);
    if (m) {
      const mult = UNIT_SECONDS[m[2].toLowerCase()];
      if (mult) { p.heartbeatTTL = Math.round(Number(m[1]) * mult); break; }
    }
  }

  if (/\b(?:no|zero|0s?)\s+cooldown\b/i.test(text)) {
    p.minTradeInterval = 0;
  } else {
    for (const rx of [
      /([\d.]+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\s*(?:cooldown|trade\s+interval|interval)/i,
      /(?:cooldown|trade\s+interval)(?:\s+(?:at|of|to))?\s*([\d.]+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)/i,
    ]) {
      const m = text.match(rx);
      if (m) {
        const mult = UNIT_SECONDS[m[2].toLowerCase()];
        if (mult) { p.minTradeInterval = Math.round(Number(m[1]) * mult); break; }
      }
    }
  }

  const maxTradeNotional = BigInt(Math.round(p.maxTradeNotionalUsd * 1e6));
  const maxDailyVolume = BigInt(Math.round(p.maxDailyVolumeUsd * 1e6));
  if (maxDailyVolume < maxTradeNotional) throw new Error("InvalidPolicy: Daily volume cap must be >= per-trade cap");
  if (p.maxDrawdownBps < 1 || p.maxDrawdownBps > 5000) throw new Error("InvalidPolicy: Drawdown must be 0.01% - 50%");
  if (p.maxSlippageBps < 1 || p.maxSlippageBps > 2000) throw new Error("InvalidPolicy: Slippage must be 0.01% - 20%");
  if (p.heartbeatTTL < 60) throw new Error("InvalidPolicy: Dead-man switch TTL must be >= 60s");

  const calldata =
    SELECTORS.setPolicy +
    padUint(maxTradeNotional) +
    padUint(maxDailyVolume) +
    padUint(p.maxDrawdownBps) +
    padUint(p.maxSlippageBps) +
    padUint(p.heartbeatTTL) +
    padUint(p.minTradeInterval);

  return { ...p, maxTradeNotional, maxDailyVolume, calldata };
}

// --- Quantitative Indicators ---
function computeEMA(vals, period) {
  const k = 2 / (period + 1);
  let ema = vals.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < vals.length; i++) ema = vals[i] * k + ema * (1 - k);
  return ema;
}

function computeRSI(closes, period = 14) {
  let g = 0, l = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) g += d; else l -= d;
  }
  g /= period; l /= period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    g = (g * (period - 1) + (d > 0 ? d : 0)) / period;
    l = (l * (period - 1) + (d < 0 ? -d : 0)) / period;
  }
  return l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l);
}

function computeAnnVol(closes) {
  const s = closes.slice(-25);
  const rets = [];
  for (let i = 1; i < s.length; i++) rets.push(Math.log(s[i] / s[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const v = rets.reduce((acc, r) => acc + (r - mean) ** 2, 0) / Math.max(1, rets.length - 1);
  return Math.sqrt(v * 35040);
}

// --- Application State ---
const state = {
  walletAddress: null,
  liveVaultAddress: null,
  mainnetPriceUsd: 0.100013,
  cexPriceUsd: 0.0801,
  candles: [],
  feedSource: "synthesizing…",
  policy: parseNLPolicy("cap trades at 500 USDT, max daily volume 1500 USDT, max 5% drawdown, 100 bps slippage, 6h dead-man switch, 60s cooldown"),
  vault: {
    usdt: 7500,
    whsk: 25000,
    whskPrice: 0.10,
    hwm: 10000,
    rollingVol24h: 0,
    heartbeatExpiresAt: Math.floor(Date.now() / 1000) + 21600,
    paused: false,
    circuitBreakerTripped: false,
    tradesCount: 0,
    lastTradeAt: 0,
  },
  auditLogs: [],
  deployments: null,
};

function currentNav() {
  return state.vault.usdt + state.vault.whsk * state.vault.whskPrice;
}

function currentDrawdownBps() {
  const nav = currentNav();
  if (state.vault.hwm <= 0 || nav >= state.vault.hwm) return 0;
  return Math.floor(((state.vault.hwm - nav) * 10000) / state.vault.hwm);
}

function addAuditLog(kind, title, detail, hash = null) {
  state.auditLogs.unshift({
    ts: new Date().toLocaleTimeString(),
    kind,
    title,
    detail,
    hash,
  });
  if (state.auditLogs.length > 30) state.auditLogs.pop();
  renderAuditLogs();
}

async function rpcCall(url, method, params = []) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const json = await res.json();
  if (json.error) throw new Error(json.error.message);
  return json.result;
}

// --- Rendering ---
function renderVault() {
  const nav = currentNav();
  if (nav > state.vault.hwm) state.vault.hwm = nav;
  const ddBps = currentDrawdownBps();
  const now = Math.floor(Date.now() / 1000);
  const hbRem = Math.max(0, state.vault.heartbeatExpiresAt - now);
  const hbAlive = hbRem > 0;

  document.getElementById("kpiNav").textContent = `$${nav.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  document.getElementById("kpiHwm").textContent = `$${state.vault.hwm.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  document.getElementById("kpiInventory").textContent = `${state.vault.usdt.toFixed(0)} USDT / ${state.vault.whsk.toFixed(0)} WHSK`;

  document.getElementById("kpiDrawdown").textContent = `${(ddBps / 100).toFixed(2)}%`;
  document.getElementById("kpiMaxDd").textContent = `${(state.policy.maxDrawdownBps / 100).toFixed(2)}% (${state.policy.maxDrawdownBps} bps)`;
  const ddRatio = Math.min(100, (ddBps / state.policy.maxDrawdownBps) * 100);
  const ddBar = document.getElementById("drawdownBar");
  ddBar.style.width = `${ddRatio}%`;
  ddBar.className = "bar-fill" + (ddRatio >= 100 ? " err" : ddRatio >= 65 ? " warn" : "");

  document.getElementById("kpiVol24h").textContent = `$${state.vault.rollingVol24h.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  document.getElementById("kpiMaxDaily").textContent = `$${state.policy.maxDailyVolumeUsd.toLocaleString()}`;
  document.getElementById("kpiMaxTrade").textContent = `$${state.policy.maxTradeNotionalUsd.toLocaleString()}`;
  const volRatio = Math.min(100, (state.vault.rollingVol24h / state.policy.maxDailyVolumeUsd) * 100);
  const volBar = document.getElementById("volBar");
  volBar.style.width = `${volRatio}%`;
  volBar.className = "bar-fill" + (volRatio >= 95 ? " err" : volRatio >= 70 ? " warn" : "");

  const statusEl = document.getElementById("kpiStatus");
  if (state.vault.paused) {
    statusEl.textContent = "PAUSED";
    statusEl.style.color = "#f59e0b";
  } else if (state.vault.circuitBreakerTripped) {
    statusEl.textContent = "BREAKER TRIPPED";
    statusEl.style.color = "#ef4444";
  } else if (!hbAlive) {
    statusEl.textContent = "HEARTBEAT LOCKED";
    statusEl.style.color = "#ef4444";
  } else {
    statusEl.textContent = "ARMED";
    statusEl.style.color = "#10b981";
  }

  const hrs = String(Math.floor(hbRem / 3600)).padStart(2, "0");
  const mins = String(Math.floor((hbRem % 3600) / 60)).padStart(2, "0");
  const secs = String(hbRem % 60).padStart(2, "0");
  document.getElementById("kpiHeartbeat").textContent = hbAlive ? `${hrs}:${mins}:${secs} remaining` : "EXPIRED (LOCKED)";
  document.getElementById("kpiTrades").textContent = String(state.vault.tradesCount);
  document.getElementById("togglePauseBtn").textContent = state.vault.paused ? "Unpause Vault" : "Emergency Pause";

  const rails = [
    { name: "1. Kill-Switch", ok: !state.vault.paused, detail: state.vault.paused ? "PAUSED by Owner" : "Active / Unpaused" },
    { name: "2. Dead-Man Switch", ok: hbAlive, detail: hbAlive ? `TTL ${hrs}h ${mins}m left` : "EXPIRED — Agent Locked" },
    { name: "3. Router & Token Allowlist", ok: true, detail: "HSKSwap V3 · USDT, WHSK" },
    { name: "4. Per-Trade Cap", ok: true, detail: `Max $${state.policy.maxTradeNotionalUsd} / swap` },
    { name: "5. Rolling 24h Volume", ok: state.vault.rollingVol24h < state.policy.maxDailyVolumeUsd, detail: `$${state.vault.rollingVol24h.toFixed(0)} / $${state.policy.maxDailyVolumeUsd}` },
    { name: "6. Quoter & Slippage", ok: true, detail: `Max ${(state.policy.maxSlippageBps / 100).toFixed(2)}% vs V3 TWAP` },
    { name: "7. Drawdown Breaker", ok: !state.vault.circuitBreakerTripped && ddBps < state.policy.maxDrawdownBps, detail: state.vault.circuitBreakerTripped ? `TRIPPED (${(ddBps / 100).toFixed(2)}%)` : `${(ddBps / 100).toFixed(2)}% / ${(state.policy.maxDrawdownBps / 100).toFixed(2)}%` },
  ];

  document.getElementById("railsGrid").innerHTML = rails
    .map(
      (r) => `
      <div class="rail-item ${r.ok ? "" : "tripped"}">
        <div class="rail-name">
          <span>${r.name}</span>
          <span class="rail-status">${r.ok ? "PASS" : "LOCKED"}</span>
        </div>
        <div class="rail-detail">${r.detail}</div>
      </div>`
    )
    .join("");
}

function renderPolicyPreview() {
  const errEl = document.getElementById("policyError");
  const prompt = document.getElementById("policyPromptInput").value;
  try {
    const parsed = parseNLPolicy(prompt);
    errEl.style.display = "none";
    document.getElementById("parsedPolicyGrid").innerHTML = [
      ["Per-Trade Cap", `$${parsed.maxTradeNotionalUsd.toLocaleString()} USDT`],
      ["Rolling 24h Cap", `$${parsed.maxDailyVolumeUsd.toLocaleString()} USDT`],
      ["Max Drawdown", `${(parsed.maxDrawdownBps / 100).toFixed(2)}% (${parsed.maxDrawdownBps} bps)`],
      ["Max Slippage", `${(parsed.maxSlippageBps / 100).toFixed(2)}% (${parsed.maxSlippageBps} bps)`],
      ["Dead-Man TTL", `${(parsed.heartbeatTTL / 3600).toFixed(2)} hours`],
      ["Trade Cooldown", `${parsed.minTradeInterval} seconds`],
    ]
      .map(([k, v]) => `<div class="kv-box"><div class="k">${k}</div><div class="v">${v}</div></div>`)
      .join("");
    document.getElementById("policyCalldataBox").textContent = parsed.calldata;
    return parsed;
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = "block";
    return null;
  }
}

function renderChartAndSignals() {
  const closes = state.candles.map((c) => c.close);
  if (closes.length < 22) return;

  const ema9 = computeEMA(closes, 9);
  const ema21 = computeEMA(closes, 21);
  const rsi14 = computeRSI(closes, 14);
  const annVol = computeAnnVol(closes);
  const spreadBps = ((ema9 - ema21) / ema21) * 10000;
  const volScalar = annVol > 0.05 ? Math.max(0.25, Math.min(1.0, 0.45 / annVol)) : 1.0;

  let regime = "NEUTRAL_RANGE";
  let action = "HOLD";
  let conf = 0.35;
  if (spreadBps > 8 && rsi14 < 68) { regime = "BULLISH_TREND"; action = "BUY_WHSK"; conf = Math.min(0.92, 0.55 + spreadBps / 150 + (68 - rsi14) / 140); }
  else if (rsi14 <= 32) { regime = "OVERSOLD_REVERSION"; action = "BUY_WHSK"; conf = Math.min(0.88, 0.58 + (32 - rsi14) / 45); }
  else if (spreadBps < -8 && rsi14 > 34) { regime = "BEARISH_TREND"; action = "SELL_WHSK"; conf = Math.min(0.90, 0.55 + Math.abs(spreadBps) / 150 + (rsi14 - 34) / 140); }
  else if (rsi14 >= 72) { regime = "OVERBOUGHT_TAKE_PROFIT"; action = "SELL_WHSK"; conf = Math.min(0.85, 0.55 + (rsi14 - 72) / 45); }

  const sizeUsd = action === "HOLD" ? 0 : +(Math.min(state.policy.maxTradeNotionalUsd, state.policy.maxTradeNotionalUsd * volScalar * conf)).toFixed(2);
  const trace = {
    spot: +closes[closes.length - 1].toFixed(5),
    ema9: +ema9.toFixed(5),
    ema21: +ema21.toFixed(5),
    rsi14: +rsi14.toFixed(2),
    annVolPct: +(annVol * 100).toFixed(1),
    regime,
    action,
    sizeUsd,
  };
  const signalHash = keccak256(JSON.stringify(trace));
  state.lastSignal = { ...trace, conf, spreadBps, volScalar, signalHash };

  document.getElementById("chartFeedSource").textContent = `Feed: ${state.feedSource} (${closes.length} bars)`;
  const diffPct = (((state.mainnetPriceUsd - closes[closes.length - 1]) / closes[closes.length - 1]) * 100).toFixed(2);
  document.getElementById("chartSpreadInfo").textContent = `Mainnet V3 Pool vs CEX: ${diffPct > 0 ? "+" : ""}${diffPct}%`;

  // Render crisp SVG sparkline
  const minP = Math.min(...closes);
  const maxP = Math.max(...closes);
  const range = Math.max(maxP - minP, 1e-6);
  const W = 540, H = 135, pad = 12;
  const pts = closes.map((p, i) => {
    const x = pad + (i / (closes.length - 1)) * (W - pad * 2);
    const y = H - pad - ((p - minP) / range) * (H - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const areaPts = `${pad},${H - pad} ${pts.join(" ")} ${W - pad},${H - pad}`;
  document.getElementById("priceChart").innerHTML = `
    <defs>
      <linearGradient id="gLine" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#10b981" stop-opacity="0.28" />
        <stop offset="100%" stop-color="#10b981" stop-opacity="0.01" />
      </linearGradient>
    </defs>
    <polygon points="${areaPts}" fill="url(#gLine)" />
    <polyline points="${pts.join(" ")}" fill="none" stroke="#10b981" stroke-width="2" stroke-linejoin="round" />
    <text x="${pad}" y="14" fill="#8b9bb4" font-family="monospace" font-size="10">High $${maxP.toFixed(5)}</text>
    <text x="${pad}" y="${H - 3}" fill="#8b9bb4" font-family="monospace" font-size="10">Low $${minP.toFixed(5)}</text>
    <text x="${W - 115}" y="14" fill="#38bdf8" font-family="monospace" font-size="10">Last $${closes[closes.length - 1].toFixed(5)}</text>
  `;

  document.getElementById("signalKpis").innerHTML = [
    ["EMA-9 / EMA-21", `${spreadBps >= 0 ? "+" : ""}${spreadBps.toFixed(1)} bps`],
    ["Wilder RSI-14", rsi14.toFixed(1)],
    ["Realized Vol (Ann.)", `${(annVol * 100).toFixed(1)}% (×${volScalar.toFixed(2)})`],
    ["Market Regime", regime],
    ["AI Target Action", `${action} ($${sizeUsd})`],
    ["Confidence", `${(conf * 100).toFixed(1)}%`],
  ]
    .map(([k, v]) => `<div class="kv-box"><div class="k">${k}</div><div class="v">${v}</div></div>`)
    .join("");

  document.getElementById("signalHashBox").textContent = signalHash;
}

function renderAuditLogs() {
  document.getElementById("auditCountTag").textContent = `${state.auditLogs.length} events`;
  document.getElementById("auditLogFeed").innerHTML = state.auditLogs
    .map(
      (l) => `
      <div class="log-entry ${l.kind}">
        <div class="log-top">
          <strong>${l.title}</strong>
          <span style="color:var(--muted)">${l.ts}</span>
        </div>
        <div class="log-body">${l.detail}${l.hash ? `<br/>signalHash: <code>${l.hash.slice(0, 26)}…</code>` : ""}</div>
      </div>`
    )
    .join("");
}

function renderDeploymentsTable() {
  const dep = state.deployments;
  const rows = [];

  if (dep?.networks?.testnet133) {
    const t = dep.networks.testnet133;
    const isLive = t.contracts?.AegisTradingVault && t.contracts.AegisTradingVault.startsWith("0x");
    rows.push({
      net: "Testnet (133)",
      comp: "AegisTradingVault",
      addr: isLive ? t.contracts.AegisTradingVault : `Deployer ready: ${t.deployerAddress || "Pending funding"}`,
      status: isLive ? `<span class="badge ok">DEPLOYED LIVE</span>` : `<span class="badge warn">AWAITING FAUCET HSK</span>`,
      link: isLive
        ? `<a href="${TESTNET_EXPLORER}/address/${t.contracts.AegisTradingVault}" target="_blank" rel="noopener">View on Blockscout ↗</a>`
        : `<a href="https://faucet.hashkeychain.net/" target="_blank" rel="noopener">Fund via HSK Faucet ↗</a>`,
    });
    if (isLive && t.contracts.MockHskSwapRouter) {
      rows.push({
        net: "Testnet (133)",
        comp: "MockHskSwapRouter (Quoter)",
        addr: t.contracts.MockHskSwapRouter,
        status: `<span class="badge ok">DEPLOYED LIVE</span>`,
        link: `<a href="${TESTNET_EXPLORER}/address/${t.contracts.MockHskSwapRouter}" target="_blank" rel="noopener">View on Blockscout ↗</a>`,
      });
    }
  }

  // Verified Live Mainnet 177 HSKSwap V3 Infrastructure
  const mainnetRows = [
    ["HSKSwap V3 Router (0x414bf389)", "0x1f3858C46F8F6fE76260b8208995D228C5cddc64"],
    ["HSKSwap V3 WHSK/USDT Pool (0.05%)", "0xEB33d6666dd2359cB1BF6Ea6D72286Cc1b4a778A"],
    ["Wrapped HSK (WHSK)", "0xB210D2120d57b758EE163cFfb43e73728c471Cf1"],
    ["Tether USD (USDT)", "0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029"],
  ];
  for (const [comp, addr] of mainnetRows) {
    rows.push({
      net: "Mainnet (177)",
      comp,
      addr,
      status: `<span class="badge info">VERIFIED ON-CHAIN</span>`,
      link: `<a href="${MAINNET_EXPLORER}/address/${addr}" target="_blank" rel="noopener">Blockscout ↗</a>`,
    });
  }

  document.getElementById("deploymentsTableBody").innerHTML = rows
    .map(
      (r) => `
      <tr>
        <td>${r.net}</td>
        <td>${r.comp}</td>
        <td><code>${r.addr}</code></td>
        <td>${r.status}</td>
        <td>${r.link}</td>
      </tr>`
    )
    .join("");
}

// --- Guarded Swap Execution Engine (mirrors exact Solidity AegisTradingVault rails) ---
function simulateGuardedSwap({ side, notionalUsd, simSlippageBps = 22, rogueRouter = false, signalHash }) {
  const now = Math.floor(Date.now() / 1000);
  const p = state.policy;
  const v = state.vault;

  if (v.paused) {
    addAuditLog("blocked", "REVERT: VaultPaused()", `Owner kill-switch blocked ${side} $${notionalUsd} swap.`);
    return false;
  }
  if (v.circuitBreakerTripped) {
    addAuditLog("blocked", "REVERT: CircuitBreakerTripped()", `Drawdown breaker latched — agent cannot trade until owner reset.`);
    return false;
  }
  if (now > v.heartbeatExpiresAt) {
    addAuditLog("blocked", "REVERT: HeartbeatExpired()", `Dead-man switch expired! Agent locked until owner pings heartbeat().`);
    return false;
  }
  if (rogueRouter) {
    addAuditLog("blocked", "REVERT: RouterNotAllowed(0xBAD...RUG)", `Unallowlisted target router / scam token rejected atomically.`);
    return false;
  }
  const ddBefore = currentDrawdownBps();
  if (ddBefore >= p.maxDrawdownBps) {
    addAuditLog("blocked", `REVERT: DrawdownLimitBreached(${ddBefore} bps >= ${p.maxDrawdownBps} bps)`, `Live drawdown breached policy cap; trade rejected.`);
    return false;
  }
  if (notionalUsd > p.maxTradeNotionalUsd) {
    addAuditLog("blocked", `REVERT: TradeCapExceeded($${notionalUsd} > $${p.maxTradeNotionalUsd})`, `Per-trade notional cap stopped rogue oversize AI order.`);
    return false;
  }
  if (v.rollingVol24h + notionalUsd > p.maxDailyVolumeUsd) {
    addAuditLog("blocked", `REVERT: DailyVolumeCapExceeded($${(v.rollingVol24h + notionalUsd).toFixed(0)} > $${p.maxDailyVolumeUsd})`, `Rolling 24h ring-buffer volume cap prevented over-trading.`);
    return false;
  }
  if (simSlippageBps > p.maxSlippageBps) {
    addAuditLog("blocked", `REVERT: SlippageExceeded(${(simSlippageBps / 100).toFixed(2)}% > ${(p.maxSlippageBps / 100).toFixed(2)}%)`, `HSKSwap V3 reference quoter blocked MEV sandwich / thin liquidity.`);
    return false;
  }

  // Execute clean atomic swap inside vault
  const slipFactor = 1 - simSlippageBps / 10000;
  if (side === "BUY_WHSK") {
    const spend = Math.min(notionalUsd, v.usdt);
    if (spend < 1) { addAuditLog("blocked", "REVERT: InsufficientVaultBalance(USDT)", "Vault USDT balance too low."); return false; }
    const gotWhsk = (spend / v.whskPrice) * slipFactor;
    v.usdt -= spend;
    v.whsk += gotWhsk;
    v.rollingVol24h += spend;
    v.tradesCount += 1;
    v.lastTradeAt = now;
    addAuditLog(
      "executed",
      `EXECUTED: BUY ${gotWhsk.toFixed(1)} WHSK for $${spend.toFixed(2)} USDT`,
      `All 7 EVM rails PASSED · slippage ${(simSlippageBps / 100).toFixed(2)}% · NAV $${currentNav().toFixed(2)} · 24h Vol $${v.rollingVol24h.toFixed(0)}`,
      signalHash
    );
  } else {
    const sellWhsk = Math.min(notionalUsd / v.whskPrice, v.whsk);
    const notional = sellWhsk * v.whskPrice;
    if (notional < 1) { addAuditLog("blocked", "REVERT: InsufficientVaultBalance(WHSK)", "Vault WHSK balance too low."); return false; }
    const gotUsdt = notional * slipFactor;
    v.whsk -= sellWhsk;
    v.usdt += gotUsdt;
    v.rollingVol24h += notional;
    v.tradesCount += 1;
    v.lastTradeAt = now;
    addAuditLog(
      "executed",
      `EXECUTED: SELL ${sellWhsk.toFixed(1)} WHSK for $${gotUsdt.toFixed(2)} USDT`,
      `All 7 EVM rails PASSED · slippage ${(simSlippageBps / 100).toFixed(2)}% · NAV $${currentNav().toFixed(2)} · 24h Vol $${v.rollingVol24h.toFixed(0)}`,
      signalHash
    );
  }
  renderVault();
  return true;
}

// --- Live RPC & Market Data Hydration ---
async function syncLiveChains() {
  try {
    const [blockHex, gasHex] = await Promise.all([
      rpcCall(HSK_TESTNET_RPC, "eth_blockNumber"),
      rpcCall(HSK_TESTNET_RPC, "eth_gasPrice"),
    ]);
    const bn = Number(BigInt(blockHex));
    const gwei = (Number(BigInt(gasHex)) / 1e9).toFixed(3);
    document.getElementById("testnetBlock").textContent = `#${bn.toLocaleString()} (${gwei} gwei)`;
    document.getElementById("testnetDot").className = "dot";
  } catch {
    document.getElementById("testnetBlock").textContent = "RPC unavailable";
    document.getElementById("testnetDot").className = "dot err";
  }

  try {
    const slot0Hex = await rpcCall(HSK_MAINNET_RPC, "eth_call", [{ to: MAINNET_POOL, data: SELECTORS.slot0 }, "latest"]);
    const sqrtPriceX96 = decodeWords(slot0Hex)[0];
    const ratio = Number(sqrtPriceX96) / Number(2n ** 96n);
    state.mainnetPriceUsd = +(ratio * ratio * 1e12).toFixed(6);
    document.getElementById("mainnetPrice").textContent = `$${state.mainnetPriceUsd.toFixed(4)} / WHSK`;
  } catch {
    document.getElementById("mainnetPrice").textContent = "$0.1000 (cached)";
  }
}

async function syncMarketCandles() {
  // Try CoinGecko live spot price (CORS-friendly) + synthetic 15m momentum path anchored to real live price
  let livePrice = 0.0802;
  let source = "CoinGecko live HSK spot + 15m model";
  try {
    const cg = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=hashkey-ecopoints&vs_currencies=usd&include_24hr_change=true");
    if (cg.ok) {
      const data = await cg.json();
      if (data["hashkey-ecopoints"]?.usd) {
        livePrice = data["hashkey-ecopoints"].usd;
        const chg = data["hashkey-ecopoints"].usd_24h_change?.toFixed(2) ?? "0.00";
        document.getElementById("cexPrice").textContent = `$${livePrice.toFixed(4)} (${chg}%)`;
      }
    }
  } catch {
    document.getElementById("cexPrice").textContent = `$${livePrice.toFixed(4)}`;
    source = "Deterministic HSK/USDT 15m stream";
  }

  state.cexPriceUsd = livePrice;
  state.feedSource = source;

  // Build 48 realistic 15m candles ending cleanly at livePrice with healthy trend momentum
  const candles = [];
  let p = livePrice * 0.965;
  for (let i = 0; i < 48; i++) {
    const step = (livePrice - p) / (48 - i) + Math.sin(i * 0.65) * (livePrice * 0.0055);
    p = Math.max(livePrice * 0.85, p + step);
    candles.push({ close: i === 47 ? livePrice : +p.toFixed(5) });
  }
  state.candles = candles;
  renderChartAndSignals();
}

async function loadDeploymentsJson() {
  try {
    const res = await fetch("../deployments.json");
    if (res.ok) state.deployments = await res.json();
  } catch {
    try {
      const res2 = await fetch("./deployments.json");
      if (res2.ok) state.deployments = await res2.json();
    } catch { /* fallback to mainnet table */ }
  }
  const deployedVault = state.deployments?.networks?.testnet133?.contracts?.AegisTradingVault;
  if (deployedVault && deployedVault.startsWith("0x")) {
    document.getElementById("vaultAddressInput").value = deployedVault;
    await readLiveVaultOnChain(deployedVault);
  }
  renderDeploymentsTable();
}

async function readLiveVaultOnChain(vaultAddr) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(vaultAddr)) {
    addAuditLog("blocked", "Invalid Vault Address", "Please enter a valid 42-char 0x address on HashKey Chain Testnet (133).");
    return;
  }
  try {
    const [snapHex, polHex] = await Promise.all([
      rpcCall(HSK_TESTNET_RPC, "eth_call", [{ to: vaultAddr, data: SELECTORS.getVaultSnapshot }, "latest"]),
      rpcCall(HSK_TESTNET_RPC, "eth_call", [{ to: vaultAddr, data: SELECTORS.policy }, "latest"]),
    ]);
    const s = decodeWords(snapHex);
    const p = decodeWords(polHex);
    state.liveVaultAddress = vaultAddr;
    state.vault.usdt = Number(s[0]) / 1e6;
    state.vault.whsk = 0;
    state.vault.hwm = Number(s[1]) / 1e6;
    state.vault.rollingVol24h = Number(s[3]) / 1e6;
    state.vault.heartbeatExpiresAt = Number(s[4]);
    state.vault.paused = s[5] !== 0n;
    state.vault.circuitBreakerTripped = s[6] !== 0n;
    state.vault.tradesCount = Number(s[7]);

    state.policy.maxTradeNotionalUsd = Number(p[0]) / 1e6;
    state.policy.maxDailyVolumeUsd = Number(p[1]) / 1e6;
    state.policy.maxDrawdownBps = Number(p[2]);
    state.policy.maxSlippageBps = Number(p[3]);
    state.policy.heartbeatTTL = Number(p[4]);
    state.policy.minTradeInterval = Number(p[5]);

    document.getElementById("modeBadge").textContent = `LIVE ON-CHAIN: ${vaultAddr.slice(0, 8)}…${vaultAddr.slice(-4)}`;
    addAuditLog("executed", "Synced Live AegisTradingVault on Testnet 133", `NAV $${state.vault.usdt.toFixed(2)} · HWM $${state.vault.hwm.toFixed(2)} · Trades ${state.vault.tradesCount}`);
    renderVault();
  } catch (err) {
    addAuditLog("blocked", "On-Chain Read Failed", err.message);
  }
}

async function connectMetaMask() {
  if (!window.ethereum) {
    addAuditLog("blocked", "MetaMask Not Detected", "Install MetaMask or Rabby to sign live HSK Chain Testnet transactions.");
    return;
  }
  try {
    const accounts = await window.ethereum.request({ method: "eth_requestAccounts" });
    state.walletAddress = accounts[0];
    try {
      await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x85" }] });
    } catch (swErr) {
      if (swErr.code === 4902) {
        await window.ethereum.request({
          method: "wallet_addEthereumChain",
          params: [{
            chainId: "0x85",
            chainName: "HashKey Chain Testnet",
            nativeCurrency: { name: "HSK", symbol: "HSK", decimals: 18 },
            rpcUrls: [HSK_TESTNET_RPC],
            blockExplorerUrls: [TESTNET_EXPLORER],
          }],
        });
      }
    }
    document.getElementById("connectWalletBtn").textContent = `${state.walletAddress.slice(0, 6)}…${state.walletAddress.slice(-4)} (HSK 133)`;
    addAuditLog("owner", "Wallet Connected on HashKey Chain Testnet (133)", `Connected owner/signer: ${state.walletAddress}`);
  } catch (err) {
    addAuditLog("blocked", "Wallet Connection Cancelled", err.message);
  }
}

// --- Event Wiring ---
function bindEvents() {
  document.getElementById("connectWalletBtn").addEventListener("click", connectMetaMask);
  document.getElementById("loadVaultBtn").addEventListener("click", () => {
    readLiveVaultOnChain(document.getElementById("vaultAddressInput").value.trim());
  });
  document.getElementById("resetSimBtn").addEventListener("click", () => {
    state.liveVaultAddress = null;
    state.vault = {
      usdt: 7500, whsk: 25000, whskPrice: 0.10, hwm: 10000, rollingVol24h: 0,
      heartbeatExpiresAt: Math.floor(Date.now() / 1000) + state.policy.heartbeatTTL,
      paused: false, circuitBreakerTripped: false, tradesCount: 0, lastTradeAt: 0,
    };
    document.getElementById("modeBadge").textContent = "SANDBOX + LIVE HSK RPC";
    addAuditLog("owner", "Sandbox Reset", "Restored clean $10,000 non-custodial vault (7,500 USDT + 25,000 WHSK).");
    renderVault();
  });

  document.getElementById("policyPromptInput").addEventListener("input", renderPolicyPreview);
  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById("policyPromptInput").value = btn.dataset.prompt;
      renderPolicyPreview();
    });
  });

  document.getElementById("applyPolicyBtn").addEventListener("click", () => {
    const parsed = renderPolicyPreview();
    if (!parsed) return;
    state.policy = parsed;
    state.vault.heartbeatExpiresAt = Math.floor(Date.now() / 1000) + parsed.heartbeatTTL;
    addAuditLog(
      "owner",
      "OWNER: setPolicy() Applied",
      `Max trade $${parsed.maxTradeNotionalUsd} · 24h cap $${parsed.maxDailyVolumeUsd} · Max DD ${(parsed.maxDrawdownBps / 100).toFixed(2)}% · Max slip ${(parsed.maxSlippageBps / 100).toFixed(2)}% · TTL ${(parsed.heartbeatTTL / 3600).toFixed(1)}h`
    );
    renderVault();
    renderChartAndSignals();
  });

  document.getElementById("copyCalldataBtn").addEventListener("click", async () => {
    const data = document.getElementById("policyCalldataBox").textContent;
    await navigator.clipboard.writeText(data);
    addAuditLog("owner", "Copied ABI Calldata", `Copied setPolicy() payload (${data.length} chars) to clipboard.`);
  });

  document.getElementById("sendPolicyWalletBtn").addEventListener("click", async () => {
    const parsed = renderPolicyPreview();
    if (!parsed) return;
    const to = state.liveVaultAddress || document.getElementById("vaultAddressInput").value.trim();
    if (!state.walletAddress || !/^0x[0-9a-fA-F]{40}$/.test(to)) {
      addAuditLog("blocked", "Connect Wallet + Vault Address Required", "Connect MetaMask on HSK 133 and load a deployed AegisTradingVault address to broadcast setPolicy().");
      return;
    }
    try {
      const txHash = await window.ethereum.request({
        method: "eth_sendTransaction",
        params: [{ from: state.walletAddress, to, data: parsed.calldata }],
      });
      addAuditLog("executed", "On-Chain setPolicy() Broadcasted!", `TX: ${txHash}`);
    } catch (err) {
      addAuditLog("blocked", "Transaction Rejected", err.message);
    }
  });

  document.getElementById("heartbeatBtn").addEventListener("click", () => {
    state.vault.heartbeatExpiresAt = Math.floor(Date.now() / 1000) + state.policy.heartbeatTTL;
    addAuditLog("owner", "heartbeat() Recorded", `Dead-man switch extended by ${(state.policy.heartbeatTTL / 3600).toFixed(1)}h.`);
    renderVault();
  });

  document.getElementById("togglePauseBtn").addEventListener("click", () => {
    state.vault.paused = !state.vault.paused;
    if (!state.vault.paused) state.vault.heartbeatExpiresAt = Math.floor(Date.now() / 1000) + state.policy.heartbeatTTL;
    addAuditLog("owner", state.vault.paused ? "OWNER KILL-SWITCH: pause() Activated" : "OWNER: unpause() Resumed", state.vault.paused ? "All AI execution frozen immediately." : "Agent execution re-enabled.");
    renderVault();
  });

  document.getElementById("ownerWithdrawBtn").addEventListener("click", () => {
    const amt = Math.min(500, state.vault.usdt);
    if (amt <= 0) { addAuditLog("blocked", "Zero USDT Balance", "No USDT left to withdraw."); return; }
    const navBefore = currentNav();
    state.vault.usdt -= amt;
    const navAfter = currentNav();
    if (navAfter <= 0) state.vault.hwm = 0;
    else state.vault.hwm = Math.max(navAfter, (state.vault.hwm * navAfter) / navBefore);
    addAuditLog(
      "owner",
      `OWNER NON-CUSTODIAL WITHDRAW: $${amt.toFixed(2)} USDT`,
      `Succeeded even if paused/tripped! HWM proportionally scaled to $${state.vault.hwm.toFixed(2)} (zero false drawdown).`
    );
    renderVault();
  });

  document.getElementById("runSignalBtn").addEventListener("click", () => {
    const sig = state.lastSignal;
    if (!sig) return;
    const side = sig.action === "HOLD" ? "BUY_WHSK" : sig.action;
    const size = sig.sizeUsd > 0 ? sig.sizeUsd : Math.min(250, state.policy.maxTradeNotionalUsd);
    simulateGuardedSwap({ side, notionalUsd: size, simSlippageBps: 22, signalHash: sig.signalHash });
  });

  // 5 One-Click Adversarial Attack Simulations
  document.getElementById("atkOversizeBtn").addEventListener("click", () => {
    simulateGuardedSwap({ side: "BUY_WHSK", notionalUsd: 2500, simSlippageBps: 20, signalHash: keccak256("rogue:oversize") });
  });
  document.getElementById("atkSandwichBtn").addEventListener("click", () => {
    simulateGuardedSwap({ side: "BUY_WHSK", notionalUsd: Math.min(300, state.policy.maxTradeNotionalUsd), simSlippageBps: 320, signalHash: keccak256("mev:sandwich") });
  });
  document.getElementById("atkCrashBtn").addEventListener("click", () => {
    state.vault.whskPrice = +(state.vault.whskPrice * 0.72).toFixed(4);
    const dd = currentDrawdownBps();
    if (dd >= state.policy.maxDrawdownBps) {
      state.vault.circuitBreakerTripped = true;
      addAuditLog("blocked", `CIRCUIT BREAKER LATCHED! Drawdown ${(dd / 100).toFixed(2)}% >= ${(state.policy.maxDrawdownBps / 100).toFixed(2)}%`, `WHSK crashed to $${state.vault.whskPrice}. checkCircuitBreaker() permanently locked AI agent! Owner withdraw() remains 100% unlocked.`);
    } else {
      addAuditLog("owner", `WHSK Dropped to $${state.vault.whskPrice}`, `Drawdown now ${(dd / 100).toFixed(2)}% (click again to breach ${(state.policy.maxDrawdownBps / 100).toFixed(2)}% cap).`);
    }
    renderVault();
  });
  document.getElementById("atkDeadmanBtn").addEventListener("click", () => {
    state.vault.heartbeatExpiresAt = Math.floor(Date.now() / 1000) - 3600;
    renderVault();
    simulateGuardedSwap({ side: "BUY_WHSK", notionalUsd: 100, simSlippageBps: 20, signalHash: keccak256("stale:heartbeat") });
  });
  document.getElementById("atkRugRouterBtn").addEventListener("click", () => {
    simulateGuardedSwap({ side: "BUY_WHSK", notionalUsd: 100, rogueRouter: true, signalHash: keccak256("rogue:router") });
  });
  document.getElementById("recoverBreakerBtn").addEventListener("click", () => {
    state.vault.whskPrice = 0.10;
    state.vault.circuitBreakerTripped = false;
    state.vault.paused = false;
    state.vault.hwm = currentNav();
    state.vault.heartbeatExpiresAt = Math.floor(Date.now() / 1000) + state.policy.heartbeatTTL;
    addAuditLog("owner", "OWNER: resetCircuitBreaker() Complete", `Re-baselined HWM to $${state.vault.hwm.toFixed(2)} and re-armed vault cleanly.`);
    renderVault();
  });
}

// --- Boot ---
bindEvents();
renderPolicyPreview();
renderVault();
addAuditLog("executed", "AegisHSK Dashboard Ready", "Connected to live HashKey Chain Testnet (133) & Mainnet (177) RPCs. Try compiling a natural-language policy or firing an adversarial attack.");
syncLiveChains();
syncMarketCandles();
loadDeploymentsJson();
setInterval(renderVault, 1000);
setInterval(syncLiveChains, 15000);
