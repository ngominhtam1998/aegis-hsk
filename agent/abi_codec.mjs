/**
 * Zero-dependency EVM ABI codec & Keccak-256 (Ethereum / Solidity standard) for Node.js v24.
 */

const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

const KECCAK_ROTC = [
  1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14,
  27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44,
];

const KECCAK_PILN = [
  10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4,
  15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
];

const MASK64 = 0xffffffffffffffffn;

function rotl64(x, n) {
  const shift = BigInt(n);
  return ((x << shift) | (x >> (64n - shift))) & MASK64;
}

function keccakF1600(st) {
  const bc = new BigUint64Array(5);
  for (let r = 0; r < 24; r++) {
    for (let i = 0; i < 5; i++) {
      bc[i] = st[i] ^ st[i + 5] ^ st[i + 10] ^ st[i + 15] ^ st[i + 20];
    }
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

/**
 * Computes Ethereum Keccak-256 hash (`0x` + 64 lowercase hex chars).
 * @param {string | Uint8Array} input UTF-8 string or raw byte array
 */
export function keccak256(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const rate = 136; // 1088 bits for Keccak-256
  const st = new BigUint64Array(25);

  let offset = 0;
  const block = new Uint8Array(rate);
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
  const rem = bytes.length - offset;
  block.set(bytes.subarray(offset));
  block[rem] ^= 0x01; // Original Keccak padding (NOT NIST SHA3 0x06)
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
    for (let b = 0; b < 8; b++) {
      out += Number((lane >> BigInt(b * 8)) & 0xffn).toString(16).padStart(2, "0");
    }
  }
  return out;
}

export function selector(signature) {
  return keccak256(signature).slice(0, 10);
}

export function padUint(value) {
  const n = BigInt(value);
  if (n < 0n) throw new Error(`Negative uint: ${value}`);
  return n.toString(16).padStart(64, "0");
}

export function padAddress(addr) {
  const clean = addr.toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{40}$/.test(clean)) throw new Error(`Invalid address: ${addr}`);
  return clean.padStart(64, "0");
}

export function padBytes32(hex) {
  const clean = hex.toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(clean)) throw new Error(`Invalid bytes32: ${hex}`);
  return clean;
}

export const SELECTORS = {
  setPolicy: "0x63b348a6",          // setPolicy((uint256,uint256,uint16,uint16,uint32,uint32))
  executeGuardedSwap: "0xfed5be5e", // executeGuardedSwap((address,address,address,uint24,uint256,uint256,uint256,bytes32))
  getVaultSnapshot: "0x2a755041",   // getVaultSnapshot()
  policy: "0x0505c8c9",             // policy()
  heartbeat: "0x3defb962",          // heartbeat()
  pause: "0x8456cb59",              // pause()
  unpause: "0x3f4ba83a",            // unpause()
  checkCircuitBreaker: "0xd2522baa",// checkCircuitBreaker()
  resetCircuitBreaker: "0xde5f8d93",// resetCircuitBreaker()
  slot0: "0x3850c7bd",              // slot0()
};

export function encodeSetPolicyCalldata(p) {
  return (
    SELECTORS.setPolicy +
    padUint(p.maxTradeNotional) +
    padUint(p.maxDailyVolume) +
    padUint(p.maxDrawdownBps) +
    padUint(p.maxSlippageBps) +
    padUint(p.heartbeatTTL) +
    padUint(p.minTradeInterval)
  );
}

export function encodeExecuteGuardedSwapCalldata(s) {
  return (
    SELECTORS.executeGuardedSwap +
    padAddress(s.router) +
    padAddress(s.tokenIn) +
    padAddress(s.tokenOut) +
    padUint(s.fee) +
    padUint(s.amountIn) +
    padUint(s.minAmountOut) +
    padUint(s.deadline) +
    padBytes32(s.signalHash)
  );
}

export function decodeWords(hexData) {
  const clean = hexData.replace(/^0x/, "");
  const words = [];
  for (let i = 0; i < clean.length; i += 64) {
    words.push(BigInt("0x" + clean.slice(i, i + 64)));
  }
  return words;
}

export function decodeVaultSnapshot(hexData) {
  const w = decodeWords(hexData);
  if (w.length < 8) throw new Error("Invalid snapshot payload");
  return {
    nav: w[0],
    highWaterMarkNav: w[1],
    drawdownBps: Number(w[2]),
    rollingVolume24h: w[3],
    heartbeatExpiresAt: Number(w[4]),
    paused: w[5] !== 0n,
    circuitBreakerTripped: w[6] !== 0n,
    totalTradesExecuted: Number(w[7]),
  };
}

export function decodePolicy(hexData) {
  const w = decodeWords(hexData);
  if (w.length < 6) throw new Error("Invalid policy payload");
  return {
    maxTradeNotional: w[0],
    maxDailyVolume: w[1],
    maxDrawdownBps: Number(w[2]),
    maxSlippageBps: Number(w[3]),
    heartbeatTTL: Number(w[4]),
    minTradeInterval: Number(w[5]),
  };
}
