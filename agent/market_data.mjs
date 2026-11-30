/**
 * Zero-cost Live Market Data & HashKey Chain RPC Telemetry Provider.
 * Sources (100% public, zero paid API keys):
 *   1. HashKey Chain Testnet (133): https://testnet.hsk.xyz
 *   2. HashKey Chain Mainnet (177): https://mainnet.hsk.xyz (HSKSwap V3 WHSK/USDT Pool slot0)
 *   3. Gate.io public spot candlesticks (`HSK_USDT`, 15m) -> fallback KuCoin (`HSK-USDT`) -> synthetic
 *   4. CoinGecko public simple price (`hashkey-ecopoints`)
 */
import { SELECTORS, decodeVaultSnapshot, decodePolicy, decodeWords } from "./abi_codec.mjs";

export const HSK_NETWORKS = {
  testnet: {
    chainId: 133,
    name: "HashKey Chain Testnet",
    rpcUrl: "https://testnet.hsk.xyz",
    explorerUrl: "https://testnet-explorer.hskchain.net",
    faucetUrl: "https://faucet.hashkeychain.net/",
  },
  mainnet: {
    chainId: 177,
    name: "HashKey Chain Mainnet",
    rpcUrl: "https://mainnet.hsk.xyz",
    explorerUrl: "https://hashkey.blockscout.com",
    contracts: {
      WHSK: "0xB210D2120d57b758EE163cFfb43e73728c471Cf1",
      USDT: "0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029",
      HSKSwapFactory: "0xD136e36610f35E0Cc3cAd40de858c151f2AA65D4",
      HSKSwapRouter: "0x1f3858C46F8F6fE76260b8208995D228C5cddc64",
      WHSK_USDT_Pool: "0xEB33d6666dd2359cB1BF6Ea6D72286Cc1b4a778A",
    },
  },
};

export async function rpcCall(rpcUrl, method, params = [], timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller.signal,
    });
    const json = await res.json();
    if (json.error) throw new Error(`RPC ${method} error: ${json.error.message}`);
    return json.result;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads live on-chain HSKSwap V3 WHSK/USDT pool spot price from HashKey Chain Mainnet (177).
 */
export async function fetchMainnetHskSwapPrice() {
  const pool = HSK_NETWORKS.mainnet.contracts.WHSK_USDT_Pool;
  const [blockHex, slot0Hex] = await Promise.all([
    rpcCall(HSK_NETWORKS.mainnet.rpcUrl, "eth_blockNumber"),
    rpcCall(HSK_NETWORKS.mainnet.rpcUrl, "eth_call", [{ to: pool, data: SELECTORS.slot0 }, "latest"]),
  ]);

  const words = decodeWords(slot0Hex);
  const sqrtPriceX96 = words[0];
  // token0 = WHSK (18 dec), token1 = USDT (6 dec) -> price = (sqrtPriceX96 / 2^96)^2 * 10^12
  const Q96 = 2n ** 96n;
  const ratioScaled = Number(sqrtPriceX96) / Number(Q96);
  const hskUsdOnChain = ratioScaled * ratioScaled * 1e12;

  return {
    chainId: 177,
    blockNumber: Number(BigInt(blockHex)),
    pool,
    sqrtPriceX96: sqrtPriceX96.toString(),
    hskUsdOnChain: +hskUsdOnChain.toFixed(6),
  };
}

/**
 * Fetches live Testnet (133) telemetry and optionally reads a deployed AegisTradingVault snapshot.
 */
export async function fetchTestnetTelemetry(vaultAddress = null) {
  const rpc = HSK_NETWORKS.testnet.rpcUrl;
  const [chainHex, blockHex, gasHex] = await Promise.all([
    rpcCall(rpc, "eth_chainId"),
    rpcCall(rpc, "eth_blockNumber"),
    rpcCall(rpc, "eth_gasPrice"),
  ]);

  const out = {
    chainId: Number(BigInt(chainHex)),
    blockNumber: Number(BigInt(blockHex)),
    gasPriceGwei: +(Number(BigInt(gasHex)) / 1e9).toFixed(4),
    vaultSnapshot: null,
    vaultPolicy: null,
  };

  if (vaultAddress) {
    const [snapHex, polHex] = await Promise.all([
      rpcCall(rpc, "eth_call", [{ to: vaultAddress, data: SELECTORS.getVaultSnapshot }, "latest"]),
      rpcCall(rpc, "eth_call", [{ to: vaultAddress, data: SELECTORS.policy }, "latest"]),
    ]);
    out.vaultSnapshot = decodeVaultSnapshot(snapHex);
    out.vaultPolicy = decodePolicy(polHex);
  }
  return out;
}

/**
 * Fetches live 15m HSK/USDT closing candles from Gate.io -> KuCoin -> synthetic deterministic fallback.
 * Returns ascending chronological closes & volumes.
 */
export async function fetchLiveHskCandles(limit = 60) {
  // 1. Primary: Gate.io public spot candlesticks for HSK_USDT
  try {
    const url = `https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=HSK_USDT&interval=15m&limit=${limit}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
    if (res.ok) {
      const rows = await res.json();
      if (Array.isArray(rows) && rows.length >= 25) {
        // Gate.io format: [timestamp, quoteVol, close, high, low, open, baseVol, isClosed]
        const candles = rows.map((r) => ({
          ts: Number(r[0]),
          open: Number(r[5]),
          high: Number(r[3]),
          low: Number(r[4]),
          close: Number(r[2]),
          quoteVolume: Number(r[1]),
        }));
        return { source: "gate.io:HSK_USDT:15m", pair: "HSK/USDT", candles };
      }
    }
  } catch {
    // Fall through to KuCoin
  }

  // 2. Fallback: KuCoin public spot candles for HSK-USDT
  try {
    const url = `https://api.kucoin.com/api/v1/market/candles?type=15min&symbol=HSK-USDT`;
    const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
    if (res.ok) {
      const body = await res.json();
      if (body?.code === "200000" && Array.isArray(body.data) && body.data.length >= 25) {
        // KuCoin returns newest first: [ts, open, close, high, low, vol, turnover]
        const candles = body.data
          .slice(0, limit)
          .reverse()
          .map((r) => ({
            ts: Number(r[0]),
            open: Number(r[1]),
            high: Number(r[3]),
            low: Number(r[4]),
            close: Number(r[2]),
            quoteVolume: Number(r[6]),
          }));
        return { source: "kucoin:HSK-USDT:15m", pair: "HSK/USDT", candles };
      }
    }
  } catch {
    // Fall through to deterministic synthetic series
  }

  // 3. Deterministic offline fallback (never crashes in sandboxed offline CI)
  const candles = [];
  let price = 0.082;
  const nowSec = Math.floor(Date.now() / 1000);
  for (let i = 0; i < limit; i++) {
    const wave = Math.sin(i / 5) * 0.0012 + (i > limit - 12 ? 0.0005 : -0.0001);
    const open = price;
    price = Math.max(0.05, +(price + wave).toFixed(5));
    candles.push({
      ts: nowSec - (limit - i) * 900,
      open,
      high: +(Math.max(open, price) * 1.003).toFixed(5),
      low: +(Math.min(open, price) * 0.997).toFixed(5),
      close: price,
      quoteVolume: 4200 + (i % 7) * 650,
    });
  }
  return { source: "synthetic:offline-fallback", pair: "HSK/USDT", candles };
}
