/**
 * Deterministic Multi-Signal Quantitative AI Trading Engine + On-Chain Risk-Rail Pre-Flight Evaluator.
 *
 * Computes:
 *   - EMA-9 / EMA-21 trend regime & normalized momentum spread
 *   - Wilder RSI-14 mean-reversion filter
 *   - Annualized realized volatility sizing multiplier
 *   - Liquidity / expected slippage pre-flight vs `policy.maxSlippageBps`
 *   - All 7 on-chain AegisTradingVault rails (pause, circuit breaker, heartbeat, cooldown,
 *     per-trade notional cap, rolling 24h volume cap, drawdown buffer)
 *   - Cryptographic `signalHash = keccak256(canonicalReasoningJson)` for on-chain auditability
 */
import { keccak256 } from "./abi_codec.mjs";

export function computeEMA(values, period) {
  if (!Array.isArray(values) || values.length < period) {
    throw new Error(`Need at least ${period} samples for EMA(${period})`);
  }
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

export function computeRSI(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length <= period) {
    throw new Error(`Need at least ${period + 1} closes for RSI(${period})`);
  }
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) avgGain += diff;
    else avgLoss += -diff;
  }
  avgGain /= period;
  avgLoss /= period;

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/**
 * Annualized realized volatility from 15m candle log returns (35,040 periods/year).
 */
export function computeRealizedVolatility(closes, lookback = 24, periodsPerYear = 35040) {
  const slice = closes.slice(-Math.min(closes.length, lookback + 1));
  if (slice.length < 3) return 0;
  const logReturns = [];
  for (let i = 1; i < slice.length; i++) {
    if (slice[i - 1] > 0 && slice[i] > 0) {
      logReturns.push(Math.log(slice[i] / slice[i - 1]));
    }
  }
  const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
  const variance = logReturns.reduce((s, r) => s + (r - mean) ** 2, 0) / (logReturns.length - 1);
  return Math.sqrt(variance * periodsPerYear);
}

/**
 * Evaluates market regime, target action, volatility-adjusted trade size, and all 7 Aegis risk rails.
 */
export function evaluateTradeDecision({
  candles,
  vaultState,
  policy,
  estimatedSlippageBps = 25,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  const closes = candles.map((c) => c.close);
  const spotPrice = closes[closes.length - 1];

  const emaFast = computeEMA(closes, 9);
  const emaSlow = computeEMA(closes, 21);
  const rsi14 = computeRSI(closes, 14);
  const realizedVol = computeRealizedVolatility(closes, 24);
  const emaSpreadBps = ((emaFast - emaSlow) / emaSlow) * 10_000;

  // Classify regime & raw directional bias
  let regime = "NEUTRAL_RANGE";
  let rawAction = "HOLD";
  let confidence = 0.35;
  const rationale = [];

  if (emaSpreadBps > 8 && rsi14 < 68) {
    regime = "BULLISH_TREND";
    rawAction = "BUY_WHSK";
    confidence = Math.min(0.92, 0.55 + emaSpreadBps / 150 + (68 - rsi14) / 140);
    rationale.push(`EMA-9 (${emaFast.toFixed(5)}) > EMA-21 (${emaSlow.toFixed(5)}) by +${emaSpreadBps.toFixed(1)} bps`);
    rationale.push(`RSI-14 at ${rsi14.toFixed(1)} confirms room before overbought`);
  } else if (rsi14 <= 32) {
    regime = "OVERSOLD_REVERSION";
    rawAction = "BUY_WHSK";
    confidence = Math.min(0.88, 0.58 + (32 - rsi14) / 45);
    rationale.push(`RSI-14 deeply oversold at ${rsi14.toFixed(1)} (mean-reversion entry)`);
  } else if (emaSpreadBps < -8 && rsi14 > 34) {
    regime = "BEARISH_TREND";
    rawAction = "SELL_WHSK";
    confidence = Math.min(0.90, 0.55 + Math.abs(emaSpreadBps) / 150 + (rsi14 - 34) / 140);
    rationale.push(`EMA-9 (${emaFast.toFixed(5)}) < EMA-21 (${emaSlow.toFixed(5)}) by ${emaSpreadBps.toFixed(1)} bps`);
    rationale.push(`RSI-14 at ${rsi14.toFixed(1)} supports defensive risk-off reduction`);
  } else if (rsi14 >= 72) {
    regime = "OVERBOUGHT_TAKE_PROFIT";
    rawAction = "SELL_WHSK";
    confidence = Math.min(0.85, 0.55 + (rsi14 - 72) / 45);
    rationale.push(`RSI-14 overbought at ${rsi14.toFixed(1)} (take-profit trim)`);
  } else {
    rationale.push(`EMA spread (${emaSpreadBps.toFixed(1)} bps) & RSI-14 (${rsi14.toFixed(1)}) inside neutral no-trade band`);
  }

  // Volatility-targeted sizing: lower size smoothly when annualized vol > 45%
  const targetAnnualVol = 0.45;
  const volScalar = realizedVol > 0.05 ? Math.max(0.25, Math.min(1.0, targetAnnualVol / realizedVol)) : 1.0;

  const maxTradeUsd = Number(BigInt(policy.maxTradeNotional)) / 1e6;
  const maxDailyUsd = Number(BigInt(policy.maxDailyVolume)) / 1e6;
  const usedDailyUsd = Number(BigInt(vaultState.rollingVolume24h ?? 0)) / 1e6;
  const remainingDailyUsd = Math.max(0, maxDailyUsd - usedDailyUsd);

  const desiredUsd = rawAction === "HOLD" ? 0 : +(maxTradeUsd * volScalar * confidence).toFixed(2);
  let cappedUsd = Math.min(desiredUsd, maxTradeUsd, remainingDailyUsd);

  // Check inventory availability for chosen side
  const availUsdtUsd = Number(BigInt(vaultState.usdtBalance ?? 0)) / 1e6;
  const availWhskUsd = (Number(BigInt(vaultState.whskBalance ?? 0)) / 1e18) * spotPrice;
  if (rawAction === "BUY_WHSK") cappedUsd = Math.min(cappedUsd, availUsdtUsd);
  if (rawAction === "SELL_WHSK") cappedUsd = Math.min(cappedUsd, availWhskUsd);
  cappedUsd = +Math.max(0, cappedUsd).toFixed(2);

  // Evaluate all 7 on-chain AegisTradingVault rails BEFORE submitting any transaction
  const blockedReasons = [];
  const rails = {
    pauseRail: !vaultState.paused,
    circuitBreakerRail: !vaultState.circuitBreakerTripped,
    deadManSwitchRail: nowSec <= Number(vaultState.heartbeatExpiresAt),
    drawdownRail: Number(vaultState.drawdownBps) < Number(policy.maxDrawdownBps),
    slippageRail: estimatedSlippageBps <= Number(policy.maxSlippageBps),
    dailyVolumeRail: remainingDailyUsd >= 1,
    perTradeCapRail: cappedUsd <= maxTradeUsd,
  };

  if (!rails.pauseRail) blockedReasons.push("VaultPaused: owner kill-switch active");
  if (!rails.circuitBreakerRail) blockedReasons.push("CircuitBreakerTripped: drawdown latch active");
  if (!rails.deadManSwitchRail) blockedReasons.push("HeartbeatExpired: dead-man switch locked agent");
  if (!rails.drawdownRail) {
    blockedReasons.push(
      `DrawdownLimitBreached: ${vaultState.drawdownBps} bps >= max ${policy.maxDrawdownBps} bps`
    );
  }
  if (!rails.slippageRail) {
    blockedReasons.push(
      `SlippageExceeded: estimated ${estimatedSlippageBps} bps > policy max ${policy.maxSlippageBps} bps`
    );
  }
  if (rawAction !== "HOLD" && !rails.dailyVolumeRail) {
    blockedReasons.push(`DailyVolumeCapExceeded: remaining 24h budget $${remainingDailyUsd.toFixed(2)}`);
  }
  if (rawAction !== "HOLD" && cappedUsd < 1) {
    blockedReasons.push(`InsufficientBalanceForSide: ${rawAction} capped size $${cappedUsd.toFixed(2)}`);
  }

  const finalAction = blockedReasons.length > 0 ? "BLOCKED_BY_RISK_RAIL" : rawAction;
  const executeNotionalUsd = finalAction === "BUY_WHSK" || finalAction === "SELL_WHSK" ? cappedUsd : 0;

  const tracePayload = {
    timestamp: nowSec,
    spotPrice: +spotPrice.toFixed(6),
    indicators: {
      ema9: +emaFast.toFixed(6),
      ema21: +emaSlow.toFixed(6),
      emaSpreadBps: +emaSpreadBps.toFixed(2),
      rsi14: +rsi14.toFixed(2),
      realizedVolAnnualPct: +(realizedVol * 100).toFixed(2),
      volScalar: +volScalar.toFixed(3),
    },
    regime,
    rawAction,
    finalAction,
    confidence: +confidence.toFixed(3),
    executeNotionalUsd,
    estimatedSlippageBps,
    rails,
    blockedReasons,
    rationale,
  };

  const signalHash = keccak256(JSON.stringify(tracePayload));

  return {
    ...tracePayload,
    signalHash,
  };
}
