/**
 * Comprehensive zero-dependency verification suite for AegisHSK AI Trading Agent.
 * Run: node agent/test_agent.mjs
 */
import assert from "node:assert/strict";
import { keccak256, selector, SELECTORS, encodeSetPolicyCalldata, encodeExecuteGuardedSwapCalldata } from "./abi_codec.mjs";
import { parseNaturalLanguagePolicy } from "./policy_parser.mjs";
import { computeEMA, computeRSI, computeRealizedVolatility, evaluateTradeDecision } from "./signals.mjs";
import { runAgentCycle } from "./run_agent.mjs";

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeCandles(closes) {
  return closes.map((c, i) => ({
    ts: 1735000000 + i * 900,
    open: c * 0.999,
    high: c * 1.002,
    low: c * 0.998,
    close: c,
    quoteVolume: 5000,
  }));
}

const basePolicy = {
  maxTradeNotional: "500000000",   // $500
  maxDailyVolume: "1500000000",    // $1500
  maxDrawdownBps: 500,             // 5%
  maxSlippageBps: 100,             // 1%
  heartbeatTTL: 21600,             // 6h
  minTradeInterval: 60,
};

const healthyVault = (nowSec = 1735050000) => ({
  nav: "10000000000",
  highWaterMarkNav: "10000000000",
  drawdownBps: 50,
  rollingVolume24h: "200000000",
  heartbeatExpiresAt: nowSec + 10000,
  paused: false,
  circuitBreakerTripped: false,
  usdtBalance: "6000000000",
  whskBalance: "40000000000000000000000",
});

// 1. Keccak-256 & Solidity ABI Selectors match Foundry `cast sig` byte-for-byte
test("Keccak-256 matches Ethereum empty vector & all Foundry Solidity selectors", () => {
  assert.equal(keccak256(""), "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  assert.equal(selector("setPolicy((uint256,uint256,uint16,uint16,uint32,uint32))"), SELECTORS.setPolicy);
  assert.equal(
    selector("executeGuardedSwap((address,address,address,uint24,uint256,uint256,uint256,bytes32))"),
    SELECTORS.executeGuardedSwap
  );
  assert.equal(selector("getVaultSnapshot()"), SELECTORS.getVaultSnapshot);
  assert.equal(selector("heartbeat()"), SELECTORS.heartbeat);
  assert.equal(selector("checkCircuitBreaker()"), SELECTORS.checkCircuitBreaker);
  assert.equal(selector("slot0()"), SELECTORS.slot0);
});

// 2. Natural-language policy parser exact prompt from spec
test("NL Policy Parser handles standard hackathon spec prompt cleanly", () => {
  const res = parseNaturalLanguagePolicy(
    "cap trades at 200 USDT, max 3% drawdown, 50 bps slippage, 6h dead-man switch"
  );
  assert.equal(res.onChainPolicy.maxTradeNotional, "200000000");
  assert.equal(res.onChainPolicy.maxDrawdownBps, 300);
  assert.equal(res.onChainPolicy.maxSlippageBps, 50);
  assert.equal(res.onChainPolicy.heartbeatTTL, 21600);
  assert.ok(res.calldata.startsWith(SELECTORS.setPolicy));
  assert.equal(res.calldata.length, 10 + 6 * 64); // 4-byte selector + 6 x 32-byte words
});

// 3. Natural-language policy parser alternate formats (daily cap, percentage slippage, cooldown, k-suffix)
test("NL Policy Parser handles k-suffix, daily cap, % slippage, minutes/days, and zero cooldown", () => {
  const res = parseNaturalLanguagePolicy(
    "max trade $1.5k, daily volume $6k, drawdown 450 bps, max slippage 0.75%, heartbeat 2d, no cooldown"
  );
  assert.equal(res.onChainPolicy.maxTradeNotional, "1500000000");
  assert.equal(res.onChainPolicy.maxDailyVolume, "6000000000");
  assert.equal(res.onChainPolicy.maxDrawdownBps, 450);
  assert.equal(res.onChainPolicy.maxSlippageBps, 75);
  assert.equal(res.onChainPolicy.heartbeatTTL, 172800);
  assert.equal(res.onChainPolicy.minTradeInterval, 0);
});

// 4. NL Policy Parser rejects unsafe bounds matching Solidity `_validatePolicy`
test("NL Policy Parser rejects drawdown > 50%, slippage > 20%, TTL < 60s, daily < per-trade", () => {
  assert.throws(() => parseNaturalLanguagePolicy("max 65% drawdown"), /maxDrawdownBps/);
  assert.throws(() => parseNaturalLanguagePolicy("slippage 25%"), /maxSlippageBps/);
  assert.throws(() => parseNaturalLanguagePolicy("30s dead-man switch"), /heartbeatTTL/);
  assert.throws(
    () => parseNaturalLanguagePolicy("cap trades at 500 USDT, daily volume 300 USDT"),
    /maxDailyVolume/
  );
});

// 5. ABI calldata encoding layout verification
test("ABI swap calldata has exact 4-byte selector + 8 static words", () => {
  const data = encodeExecuteGuardedSwapCalldata({
    router: "0x1f3858C46F8F6fE76260b8208995D228C5cddc64",
    tokenIn: "0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029",
    tokenOut: "0xB210D2120d57b758EE163cFfb43e73728c471Cf1",
    fee: 500,
    amountIn: "200000000",
    minAmountOut: "1980000000000000000000",
    deadline: 1735060000,
    signalHash: keccak256("test-signal"),
  });
  assert.ok(data.startsWith(SELECTORS.executeGuardedSwap));
  assert.equal(data.length, 10 + 8 * 64);
});

// 6. Multi-signal engine: Healthy Bullish EMA uptrend (with pullbacks, RSI < 68) produces BUY_WHSK
test("Signal Engine detects BULLISH_TREND and sizes within per-trade cap", () => {
  // Base flat consolidation followed by controlled breakout with pullbacks -> EMA9 > EMA21, RSI ~56-64
  const closes = [
    ...Array(20).fill(0.080),
    0.0805, 0.0810, 0.0804, 0.0812, 0.0818, 0.0811, 0.0819, 0.0825, 0.0818, 0.0826,
    0.0831, 0.0824, 0.0832, 0.0829, 0.0836, 0.0830, 0.0838, 0.0833, 0.0840, 0.0836,
  ];
  const decision = evaluateTradeDecision({
    candles: makeCandles(closes),
    vaultState: healthyVault(),
    policy: basePolicy,
    estimatedSlippageBps: 25,
    nowSec: 1735050000,
  });
  assert.equal(decision.regime, "BULLISH_TREND");
  assert.equal(decision.finalAction, "BUY_WHSK");
  assert.ok(decision.executeNotionalUsd > 0 && decision.executeNotionalUsd <= 500);
  assert.match(decision.signalHash, /^0x[0-9a-f]{64}$/);
});

// 7. Multi-signal engine: Healthy Bearish EMA downtrend (with bounces, RSI > 34) produces SELL_WHSK
test("Signal Engine detects BEARISH_TREND and produces SELL_WHSK", () => {
  const closes = [
    ...Array(20).fill(0.100),
    0.0994, 0.0989, 0.0995, 0.0987, 0.0981, 0.0988, 0.0979, 0.0973, 0.0980, 0.0972,
    0.0966, 0.0973, 0.0964, 0.0969, 0.0961, 0.0967, 0.0958, 0.0964, 0.0956, 0.0960,
  ];
  const decision = evaluateTradeDecision({
    candles: makeCandles(closes),
    vaultState: healthyVault(),
    policy: basePolicy,
    estimatedSlippageBps: 25,
    nowSec: 1735050000,
  });
  assert.equal(decision.regime, "BEARISH_TREND");
  assert.equal(decision.finalAction, "SELL_WHSK");
  assert.ok(decision.executeNotionalUsd > 0 && decision.executeNotionalUsd <= 500);
});

// 7b. Mean-reversion extremes: Overbought RSI >= 72 triggers take-profit trim, Oversold RSI <= 32 triggers dip buy
test("Signal Engine triggers OVERBOUGHT_TAKE_PROFIT and OVERSOLD_REVERSION mean-reversion rails", () => {
  const parabolicUp = Array.from({ length: 40 }, (_, i) => +(0.08 + i * 0.001).toFixed(5));
  const overbought = evaluateTradeDecision({
    candles: makeCandles(parabolicUp),
    vaultState: healthyVault(),
    policy: basePolicy,
    nowSec: 1735050000,
  });
  assert.equal(overbought.regime, "OVERBOUGHT_TAKE_PROFIT");
  assert.equal(overbought.finalAction, "SELL_WHSK");

  const waterfallDown = Array.from({ length: 40 }, (_, i) => +(0.12 - i * 0.001).toFixed(5));
  const oversold = evaluateTradeDecision({
    candles: makeCandles(waterfallDown),
    vaultState: healthyVault(),
    policy: basePolicy,
    nowSec: 1735050000,
  });
  assert.equal(oversold.regime, "OVERSOLD_REVERSION");
  assert.equal(oversold.finalAction, "BUY_WHSK");
});

// 8. High volatility downscales position size smoothly
test("Signal Engine scales position size down in high-volatility regimes", () => {
  const calm = Array.from({ length: 40 }, (_, i) => +(0.08 + i * 0.0003 + (i % 2 === 0 ? 0.0001 : -0.00005)).toFixed(5));
  const wild = Array.from({ length: 40 }, (_, i) => +(0.08 + i * 0.0003 + (i % 2 === 0 ? 0.0045 : -0.004)).toFixed(5));
  const dCalm = evaluateTradeDecision({ candles: makeCandles(calm), vaultState: healthyVault(), policy: basePolicy, nowSec: 1735050000 });
  const dWild = evaluateTradeDecision({ candles: makeCandles(wild), vaultState: healthyVault(), policy: basePolicy, nowSec: 1735050000 });
  assert.ok(dWild.indicators.realizedVolAnnualPct > dCalm.indicators.realizedVolAnnualPct);
  assert.ok(dWild.indicators.volScalar < dCalm.indicators.volScalar);
});

// 9. Pre-flight risk rails block trades on slippage, drawdown, expired heartbeat, pause, circuit breaker
test("Pre-flight engine blocks trades on excessive slippage, drawdown breach, dead-man expiry & pause", () => {
  const bull = makeCandles(Array.from({ length: 40 }, (_, i) => +(0.08 + i * 0.0004).toFixed(5)));

  const slipBlocked = evaluateTradeDecision({
    candles: bull,
    vaultState: healthyVault(),
    policy: basePolicy,
    estimatedSlippageBps: 250, // > 100 bps policy max
    nowSec: 1735050000,
  });
  assert.equal(slipBlocked.finalAction, "BLOCKED_BY_RISK_RAIL");
  assert.equal(slipBlocked.rails.slippageRail, false);

  const ddBlocked = evaluateTradeDecision({
    candles: bull,
    vaultState: { ...healthyVault(), drawdownBps: 550 },
    policy: basePolicy,
    nowSec: 1735050000,
  });
  assert.equal(ddBlocked.finalAction, "BLOCKED_BY_RISK_RAIL");
  assert.equal(ddBlocked.rails.drawdownRail, false);

  const hbBlocked = evaluateTradeDecision({
    candles: bull,
    vaultState: { ...healthyVault(), heartbeatExpiresAt: 1735040000 },
    policy: basePolicy,
    nowSec: 1735050000,
  });
  assert.equal(hbBlocked.finalAction, "BLOCKED_BY_RISK_RAIL");
  assert.equal(hbBlocked.rails.deadManSwitchRail, false);

  const pausedBlocked = evaluateTradeDecision({
    candles: bull,
    vaultState: { ...healthyVault(), paused: true },
    policy: basePolicy,
    nowSec: 1735050000,
  });
  assert.equal(pausedBlocked.finalAction, "BLOCKED_BY_RISK_RAIL");
  assert.equal(pausedBlocked.rails.pauseRail, false);
});

// 10. Indicator sanity checks
test("EMA, RSI-14 and Realized Volatility math bounds hold", () => {
  const flat = Array(30).fill(0.10);
  assert.equal(+computeEMA(flat, 9).toFixed(6), 0.1);
  assert.equal(computeRSI(flat, 14), 50);
  assert.equal(computeRealizedVolatility(flat, 24), 0);
});

// 11. Live end-to-end dry-run against real HSK Chain Mainnet/Testnet RPCs + public HSK-USDT market feed
test("Live end-to-end dry-run fetches real HSK Chain 133/177 telemetry & HSK/USDT candles", async () => {
  const report = await runAgentCycle({
    dryRun: true,
    policyPrompt: "cap trades at 250 USDT, daily volume 1200 USDT, max 4% drawdown, 75 bps slippage, 6h dead-man switch",
  });
  assert.equal(report.mode, "DRY_RUN");
  assert.equal(report.networks.testnet133.chainId, 133);
  assert.ok(report.networks.testnet133.blockNumber > 30_000_000);
  assert.equal(report.networks.mainnet177Pool.chainId, 177);
  assert.ok(report.networks.mainnet177Pool.hskUsdOnChain > 0.01);
  assert.ok(report.marketFeed.candleCount >= 25);
  assert.match(report.decision.signalHash, /^0x[0-9a-f]{64}$/);
});

let passed = 0;
for (const t of tests) {
  try {
    await t.fn();
    passed++;
    console.log(`  [PASS] ${t.name}`);
  } catch (err) {
    console.error(`  [FAIL] ${t.name}\n         ${err.stack}`);
    process.exitCode = 1;
  }
}
console.log(`\nAegisHSK Agent Test Suite: ${passed}/${tests.length} passed`);
