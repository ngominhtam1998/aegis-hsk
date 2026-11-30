/**
 * Natural-Language Risk Policy Parser -> Exact Solidity AegisTradingVault.RiskPolicy + ABI Calldata.
 *
 * Example:
 *   "cap trades at 200 USDT, max daily volume 1200 USDT, max 3% drawdown, 50 bps slippage, 6h dead-man switch, 90s cooldown"
 */
import { encodeSetPolicyCalldata } from "./abi_codec.mjs";

export const DEFAULT_POLICY = {
  maxTradeNotionalUsd: 250,
  maxDailyVolumeUsd: 1000,
  maxDrawdownBps: 500,    // 5.00%
  maxSlippageBps: 100,    // 1.00%
  heartbeatTTL: 21600,    // 6 hours
  minTradeInterval: 60,   // 60 seconds
};

const UNIT_SECONDS = {
  s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
  m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
  d: 86400, day: 86400, days: 86400,
};

function parseUsdAmount(str) {
  const cleaned = str.replace(/[,_\s$]/g, "").toLowerCase();
  const mult = cleaned.endsWith("k") ? 1000 : 1;
  const num = Number(cleaned.replace(/k$/, ""));
  return Number.isFinite(num) && num > 0 ? num * mult : null;
}

function parseBps(rawNum, unit) {
  const n = Number(rawNum);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (unit && unit.toLowerCase().includes("bp")) return Math.round(n);
  // Treat percentage values (e.g. "3%", "0.75%")
  return Math.round(n * 100);
}

function parseDurationSeconds(numStr, unitStr) {
  const n = Number(numStr);
  const mult = UNIT_SECONDS[unitStr.toLowerCase()];
  if (!Number.isFinite(n) || n < 0 || !mult) return null;
  return Math.round(n * mult);
}

/**
 * Parses a natural-language policy instruction into validated on-chain RiskPolicy + ABI calldata.
 * @param {string} prompt
 * @param {object} [basePolicy]
 */
export function parseNaturalLanguagePolicy(prompt, basePolicy = DEFAULT_POLICY) {
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("Policy prompt cannot be empty");
  }

  const text = prompt.trim();
  const parsed = { ...basePolicy };
  const matchedFields = [];

  // 1. Per-trade notional cap
  const tradePatterns = [
    /(?:cap\s+trades?\s+(?:at|to)|max(?:imum)?\s+(?:per[- ]?)?trade(?:\s+(?:size|cap|notional))?(?:\s+(?:at|of|to))?|per[- ]?trade(?:\s+cap)?(?:\s+at)?)\s*\$?([\d,._]+k?)\s*(?:usdt|usdc|usd)?/i,
    /\$?([\d,._]+k?)\s*(?:usdt|usdc|usd)\s*(?:per\s*(?:trade|swap)|max\s*trade)/i,
  ];
  for (const rx of tradePatterns) {
    const m = text.match(rx);
    if (m) {
      const val = parseUsdAmount(m[1]);
      if (val !== null) {
        parsed.maxTradeNotionalUsd = val;
        matchedFields.push("maxTradeNotional");
        break;
      }
    }
  }

  // 2. Rolling 24h volume cap
  const dailyPatterns = [
    /(?:max(?:imum)?\s+)?(?:daily|24h|24-hour)\s*(?:volume|cap|limit|budget)(?:\s+(?:at|of|to))?\s*\$?([\d,._]+k?)\s*(?:usdt|usdc|usd)?/i,
    /\$?([\d,._]+k?)\s*(?:usdt|usdc|usd)\s*(?:daily|24h|per\s*day)/i,
  ];
  let explicitDaily = false;
  for (const rx of dailyPatterns) {
    const m = text.match(rx);
    if (m) {
      const val = parseUsdAmount(m[1]);
      if (val !== null) {
        parsed.maxDailyVolumeUsd = val;
        explicitDaily = true;
        matchedFields.push("maxDailyVolume");
        break;
      }
    }
  }
  if (!explicitDaily && parsed.maxDailyVolumeUsd < parsed.maxTradeNotionalUsd) {
    parsed.maxDailyVolumeUsd = Math.max(parsed.maxTradeNotionalUsd * 4, parsed.maxTradeNotionalUsd);
  }

  // 3. Hard max drawdown
  const ddPatterns = [
    /(?:max(?:imum)?\s+)?(?:drawdown|dd)(?:\s+(?:cap|limit|breaker|at|of))?\s*([\d.]+)\s*(%|bps?|bp)/i,
    /(?:max(?:imum)?\s+)?([\d.]+)\s*(%|bps?|bp)\s*(?:max(?:imum)?\s+)?(?:drawdown|dd)/i,
  ];
  for (const rx of ddPatterns) {
    const m = text.match(rx);
    if (m) {
      const bps = parseBps(m[1], m[2]);
      if (bps !== null) {
        parsed.maxDrawdownBps = bps;
        matchedFields.push("maxDrawdownBps");
        break;
      }
    }
  }

  // 4. Slippage guard
  const slipPatterns = [
    /(?:max(?:imum)?\s+)?slippage(?:\s+(?:cap|limit|at|of))?\s*([\d.]+)\s*(%|bps?|bp)/i,
    /(?:max(?:imum)?\s+)?([\d.]+)\s*(%|bps?|bp)\s*(?:max(?:imum)?\s+)?slippage/i,
  ];
  for (const rx of slipPatterns) {
    const m = text.match(rx);
    if (m) {
      const bps = parseBps(m[1], m[2]);
      if (bps !== null) {
        parsed.maxSlippageBps = bps;
        matchedFields.push("maxSlippageBps");
        break;
      }
    }
  }

  // 5. Dead-man switch / Heartbeat TTL
  const hbPatterns = [
    /([\d.]+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\s*(?:dead[- ]?man(?:\s+switch)?|heartbeat(?:\s+ttl)?|ttl)/i,
    /(?:dead[- ]?man(?:\s+switch)?|heartbeat(?:\s+ttl)?|ttl)(?:\s+(?:at|of|to))?\s*([\d.]+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)/i,
  ];
  for (const rx of hbPatterns) {
    const m = text.match(rx);
    if (m) {
      const secs = parseDurationSeconds(m[1], m[2]);
      if (secs !== null) {
        parsed.heartbeatTTL = secs;
        matchedFields.push("heartbeatTTL");
        break;
      }
    }
  }

  // 6. Trade cooldown interval
  if (/\b(?:no|zero|0s?)\s+cooldown\b/i.test(text)) {
    parsed.minTradeInterval = 0;
    matchedFields.push("minTradeInterval");
  } else {
    const cdPatterns = [
      /([\d.]+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\s*(?:cooldown|trade\s+interval|interval)/i,
      /(?:cooldown|trade\s+interval)(?:\s+(?:at|of|to))?\s*([\d.]+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)/i,
    ];
    for (const rx of cdPatterns) {
      const m = text.match(rx);
      if (m) {
        const secs = parseDurationSeconds(m[1], m[2]);
        if (secs !== null) {
          parsed.minTradeInterval = secs;
          matchedFields.push("minTradeInterval");
          break;
        }
      }
    }
  }

  // Enforce exact AegisTradingVault._validatePolicy invariants
  const maxTradeNotional = BigInt(Math.round(parsed.maxTradeNotionalUsd * 1e6));
  const maxDailyVolume = BigInt(Math.round(parsed.maxDailyVolumeUsd * 1e6));

  if (maxTradeNotional <= 0n) throw new Error("InvalidPolicy: maxTradeNotional must be > 0");
  if (maxDailyVolume < maxTradeNotional) {
    throw new Error("InvalidPolicy: maxDailyVolume must be >= maxTradeNotional");
  }
  if (parsed.maxDrawdownBps < 1 || parsed.maxDrawdownBps > 5000) {
    throw new Error(`InvalidPolicy: maxDrawdownBps (${parsed.maxDrawdownBps}) must be between 1 and 5000 (50%)`);
  }
  if (parsed.maxSlippageBps < 1 || parsed.maxSlippageBps > 2000) {
    throw new Error(`InvalidPolicy: maxSlippageBps (${parsed.maxSlippageBps}) must be between 1 and 2000 (20%)`);
  }
  if (parsed.heartbeatTTL < 60) {
    throw new Error(`InvalidPolicy: heartbeatTTL (${parsed.heartbeatTTL}s) must be >= 60s`);
  }

  const onChainPolicy = {
    maxTradeNotional: maxTradeNotional.toString(),
    maxDailyVolume: maxDailyVolume.toString(),
    maxDrawdownBps: parsed.maxDrawdownBps,
    maxSlippageBps: parsed.maxSlippageBps,
    heartbeatTTL: parsed.heartbeatTTL,
    minTradeInterval: parsed.minTradeInterval,
  };

  const calldata = encodeSetPolicyCalldata(onChainPolicy);

  return {
    prompt: text,
    matchedFields,
    human: {
      maxTradeNotionalUsd: parsed.maxTradeNotionalUsd,
      maxDailyVolumeUsd: parsed.maxDailyVolumeUsd,
      maxDrawdownPct: +(parsed.maxDrawdownBps / 100).toFixed(2),
      maxSlippagePct: +(parsed.maxSlippageBps / 100).toFixed(2),
      heartbeatHours: +(parsed.heartbeatTTL / 3600).toFixed(2),
      cooldownSeconds: parsed.minTradeInterval,
    },
    onChainPolicy,
    calldata,
  };
}
