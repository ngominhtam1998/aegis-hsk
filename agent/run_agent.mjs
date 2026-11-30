#!/usr/bin/env node
/**
 * AegisHSK Autonomous Risk-Guarded AI Trading Agent Runner (Node.js v24, zero paid API keys).
 *
 * Usage:
 *   node agent/run_agent.mjs --dry-run [--policy "cap trades at 200 USDT, max 3% drawdown, 50 bps slippage, 6h dead-man switch"]
 *   node agent/run_agent.mjs --live --vault 0x... --router 0x... --usdt 0x... --whsk 0x...
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseNaturalLanguagePolicy, DEFAULT_POLICY } from "./policy_parser.mjs";
import { fetchLiveHskCandles, fetchMainnetHskSwapPrice, fetchTestnetTelemetry, HSK_NETWORKS } from "./market_data.mjs";
import { evaluateTradeDecision } from "./signals.mjs";
import { encodeExecuteGuardedSwapCalldata } from "./abi_codec.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = { dryRun: true, policyPrompt: null, vault: null, router: null, usdt: null, whsk: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--live") args.dryRun = false;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--policy" && argv[i + 1]) args.policyPrompt = argv[++i];
    else if (a === "--vault" && argv[i + 1]) args.vault = argv[++i];
    else if (a === "--router" && argv[i + 1]) args.router = argv[++i];
    else if (a === "--usdt" && argv[i + 1]) args.usdt = argv[++i];
    else if (a === "--whsk" && argv[i + 1]) args.whsk = argv[++i];
  }
  return args;
}

export async function runAgentCycle(opts = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const policyResult = opts.policyPrompt
    ? parseNaturalLanguagePolicy(opts.policyPrompt)
    : parseNaturalLanguagePolicy(
        `cap trades at ${DEFAULT_POLICY.maxTradeNotionalUsd} USDT, max daily volume ${DEFAULT_POLICY.maxDailyVolumeUsd} USDT, max 5% drawdown, 100 bps slippage, 6h dead-man switch, 60s cooldown`
      );

  // Pull live public market data & HashKey Chain RPC telemetry in parallel
  const [candleFeed, mainnetPool, testnetTel] = await Promise.all([
    fetchLiveHskCandles(60),
    fetchMainnetHskSwapPrice().catch((e) => ({ error: e.message })),
    fetchTestnetTelemetry(opts.vault || null).catch((e) => ({ error: e.message })),
  ]);

  const activePolicy = testnetTel?.vaultPolicy
    ? {
        maxTradeNotional: testnetTel.vaultPolicy.maxTradeNotional.toString(),
        maxDailyVolume: testnetTel.vaultPolicy.maxDailyVolume.toString(),
        maxDrawdownBps: testnetTel.vaultPolicy.maxDrawdownBps,
        maxSlippageBps: testnetTel.vaultPolicy.maxSlippageBps,
        heartbeatTTL: testnetTel.vaultPolicy.heartbeatTTL,
        minTradeInterval: testnetTel.vaultPolicy.minTradeInterval,
      }
    : policyResult.onChainPolicy;

  const vaultState = testnetTel?.vaultSnapshot
    ? {
        nav: testnetTel.vaultSnapshot.nav.toString(),
        highWaterMarkNav: testnetTel.vaultSnapshot.highWaterMarkNav.toString(),
        drawdownBps: testnetTel.vaultSnapshot.drawdownBps,
        rollingVolume24h: testnetTel.vaultSnapshot.rollingVolume24h.toString(),
        heartbeatExpiresAt: testnetTel.vaultSnapshot.heartbeatExpiresAt,
        paused: testnetTel.vaultSnapshot.paused,
        circuitBreakerTripped: testnetTel.vaultSnapshot.circuitBreakerTripped,
        usdtBalance: testnetTel.vaultSnapshot.nav.toString(),
        whskBalance: "5000000000000000000000",
      }
    : {
        nav: "10000000000", // $10,000 simulated vault
        highWaterMarkNav: "10000000000",
        drawdownBps: 45,
        rollingVolume24h: "250000000", // $250 used today
        heartbeatExpiresAt: nowSec + activePolicy.heartbeatTTL,
        paused: false,
        circuitBreakerTripped: false,
        usdtBalance: "7500000000",        // $7,500 USDT
        whskBalance: "25000000000000000000000", // 25,000 WHSK
      };

  const decision = evaluateTradeDecision({
    candles: candleFeed.candles,
    vaultState,
    policy: activePolicy,
    estimatedSlippageBps: 25,
    nowSec,
  });

  // Build exact swap calldata preview when actionable
  const router = opts.router || HSK_NETWORKS.mainnet.contracts.HSKSwapRouter;
  const usdt = opts.usdt || HSK_NETWORKS.mainnet.contracts.USDT;
  const whsk = opts.whsk || HSK_NETWORKS.mainnet.contracts.WHSK;

  let swapCalldata = null;
  if (decision.finalAction === "BUY_WHSK" || decision.finalAction === "SELL_WHSK") {
    const isBuy = decision.finalAction === "BUY_WHSK";
    const amountIn = isBuy
      ? BigInt(Math.round(decision.executeNotionalUsd * 1e6))
      : BigInt(Math.round((decision.executeNotionalUsd / decision.spotPrice) * 1e18));
    const expectedOut = isBuy
      ? BigInt(Math.round((decision.executeNotionalUsd / decision.spotPrice) * 1e18))
      : BigInt(Math.round(decision.executeNotionalUsd * 1e6));
    const minOut = (expectedOut * BigInt(10_000 - activePolicy.maxSlippageBps)) / 10_000n;

    swapCalldata = encodeExecuteGuardedSwapCalldata({
      router,
      tokenIn: isBuy ? usdt : whsk,
      tokenOut: isBuy ? whsk : usdt,
      fee: 500,
      amountIn: amountIn.toString(),
      minAmountOut: minOut.toString(),
      deadline: nowSec + 300,
      signalHash: decision.signalHash,
    });
  }

  let liveTxHash = null;
  if (opts.dryRun === false && swapCalldata && opts.vault) {
    const pk = process.env.AGENT_PRIVATE_KEY || process.env.DEPLOYER_PRIVATE_KEY;
    if (!pk) throw new Error("Missing AGENT_PRIVATE_KEY or DEPLOYER_PRIVATE_KEY for --live execution");
    const castBin = process.platform === "win32"
      ? path.join(process.env.USERPROFILE || "", ".foundry", "bin", "cast.exe")
      : "cast";
    const out = execFileSync(
      castBin,
      ["send", opts.vault, swapCalldata, "--rpc-url", HSK_NETWORKS.testnet.rpcUrl, "--private-key", pk, "--json"],
      { encoding: "utf8" }
    );
    const receipt = JSON.parse(out);
    liveTxHash = receipt.transactionHash;
  }

  const report = {
    mode: opts.dryRun === false ? "LIVE_TESTNET" : "DRY_RUN",
    generatedAt: new Date(nowSec * 1000).toISOString(),
    liveTxHash,
    liveExplorerUrl: liveTxHash ? `${HSK_NETWORKS.testnet.explorerUrl}/tx/${liveTxHash}` : null,
    networks: {
      testnet133: testnetTel,
      mainnet177Pool: mainnetPool,
    },
    marketFeed: {
      source: candleFeed.source,
      pair: candleFeed.pair,
      candleCount: candleFeed.candles.length,
      latestCloseUsd: decision.spotPrice,
      cexVsMainnetDexSpreadPct:
        mainnetPool?.hskUsdOnChain && decision.spotPrice
          ? +(((mainnetPool.hskUsdOnChain - decision.spotPrice) / decision.spotPrice) * 100).toFixed(2)
          : null,
    },
    policyParsed: policyResult,
    decision,
    swapCalldata,
  };

  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const report = await runAgentCycle(args);

  const outPath = path.join(__dirname, "last_run.json");
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));

  console.log("=== AegisHSK AI Trading Agent Cycle ===");
  console.log(`Mode:           ${report.mode}`);
  console.log(`Market Source:  ${report.marketFeed.source} (${report.marketFeed.candleCount} candles)`);
  console.log(`HSK Spot Price: $${report.marketFeed.latestCloseUsd} | Mainnet V3 Pool: $${report.networks.mainnet177Pool?.hskUsdOnChain ?? "N/A"}`);
  console.log(`Testnet (133):  Block #${report.networks.testnet133?.blockNumber ?? "N/A"} | Gas ${report.networks.testnet133?.gasPriceGwei ?? "N/A"} gwei`);
  console.log(`Indicators:     EMA9=${report.decision.indicators.ema9} EMA21=${report.decision.indicators.ema21} (${report.decision.indicators.emaSpreadBps} bps) | RSI14=${report.decision.indicators.rsi14} | AnnVol=${report.decision.indicators.realizedVolAnnualPct}%`);
  console.log(`Regime/Action:  ${report.decision.regime} -> ${report.decision.finalAction} (size: $${report.decision.executeNotionalUsd}, conf: ${(report.decision.confidence * 100).toFixed(1)}%)`);
  console.log(`Signal Hash:    ${report.decision.signalHash}`);
  console.log(`Policy Calldata:${report.policyParsed.calldata.slice(0, 42)}...`);
  if (report.swapCalldata) {
    console.log(`Swap Calldata:  ${report.swapCalldata.slice(0, 42)}...`);
  }
  console.log(`Saved trace ->  ${outPath}`);
}
