# AegisHSK â€” DoraHacks HSK Chain Horizon Hackathon Â· Seoul Submission Pack

> **Hackathon:** HSK Chain Horizon Hackathon Â· Seoul (HashKey Chain)  
> **Track:** `Track 1: AI Agent Trading`  
> **Deadline:** `2026-12-03 04:00 UTC`  
> **License:** 100% Open-Source MIT Â· Zero Custody Risk Â· Zero Paid API Dependencies  
> **Contact:** Telegram `@tamngo225`

---

## Copy-Paste DoraHacks BUIDL Fields

### Project Name
`AegisHSK`

### Tagline (85 chars â€” strictly <= 100 chars)
`Non-custodial 7-rail EVM risk vault & multi-signal AI trading agent on HashKey Chain.`

### Track
`Track 1: AI Agent Trading`

### Contact
- **Telegram:** `@tamngo225`
- **GitHub:** `https://github.com/ngominhtam1998`

### Live Links
- **GitHub Repository:** `https://github.com/ngominhtam1998/aegis-hsk`
- **Live Interactive Web App (GitHub Pages):** `https://ngominhtam1998.github.io/aegis-hsk/`
- **Demo Video (90s 1080p Broadcast MP4):** https://qu.ax/Sw0aE (direct 90s 1080p MP4; mirror: https://github.com/ngominhtam1998/aegis-hsk/releases/download/v1.0.0/aegis_hsk_demo_90s.mp4) (also mirrored on GitHub Release `v1.0.0`; reproducible via `python scripts/build_demo_video.py`)

---

## Problem

Autonomous AI trading agents today force retail and institutional users into an unacceptable trade-off:
1. **Unbounded Key Custody Risk:** Handing a hot private key to an autonomous LLM or quant bot means a single hallucination, prompt injection, runaway loop, or compromised signer can drain 100% of funds in one block.
2. **DEX Execution & Sandwich Exposure:** Thin liquidity pools, malicious routers, and zero-`minAmountOut` swaps expose automated agents to catastrophic MEV sandwiches and short-delivery exploits.
3. **Midnight Double-Spend & Silent Monitoring Failures:** Naive daily limits reset at UTC midnight (allowing 2x cap extraction across `23:59 â†’ 00:01`), and crashed risk monitors leave bots trading blind.

---

## Solution

**AegisHSK** separates **custody & risk governance (`owner`)** from **trade execution (`agent`)** inside a non-custodial Solidity vault (`AegisTradingVault.sol`) built specifically for **HashKey Chain (`Testnet 133` & `Mainnet 177`)**.

Every autonomous trade submitted via `executeGuardedSwap(..., signalHash)` must pass **7 atomic EVM risk rails in the exact same transaction**, or the EVM reverts cleanly and leaves user funds untouched:

1. **Instant Emergency Kill-Switch (`VaultPaused`):** Owner freezes all AI execution in 1 transaction while `withdraw()` and `emergencyWithdrawAll()` stay **100% unlocked** even when paused, breaker-tripped, or heartbeat-expired.
2. **Dead-Man Switch & Cooldown (`HeartbeatExpired` / `TradeCooldownActive`):** Enforces `block.timestamp <= lastHeartbeat + heartbeatTTL` plus `minTradeInterval` to stop runaway loops if off-chain monitoring goes dark.
3. **Strict Router/Token Allowlists & Hardcoded Recipient (`RouterNotAllowed` / `TokenNotAllowed`):** Zero arbitrary calls; `recipient: address(this)` is hardcoded into `IHskSwapRouter.exactInputSingle` (`0x414bf389`); residual ERC-20 approvals are reset to `0` immediately after every swap.
4. **Per-Trade Notional Cap (`TradeCapExceeded`):** Values input tokens in `quoteAsset` (USDT) via on-chain reference quoter and enforces `tradeNotional <= maxTradeNotional`.
5. **True Rolling 24h Volume Cap (`DailyVolumeCapExceeded`):** Fixed `O(24)` circular ring buffer of hourly buckets (`VolumeBucket[24]`) â€” mathematically immune to UTC midnight double-spend exploits.
6. **HSKSwap V3 TWAP Slippage & Balance-Delta Guard (`SlippageExceeded`):** Queries `HskSwapV3TwapQuoter` (`observe()` TWAP with `slot0()` fallback), enforces `max(params.minAmountOut, policyMinOut)` (so a rogue agent passing `minAmountOut = 0` cannot bypass policy), and verifies actual `balanceAfter - balanceBefore` to catch lying or fee-on-transfer routers.
7. **High-Water-Mark Drawdown Circuit Breaker (`DrawdownLimitBreached` / `CircuitBreakerTripped`):** Tracks portfolio NAV across all allowlisted tokens, scales HWM proportionally on owner withdrawals (zero false trips), enforces drawdown pre- and post-trade, and allows permissionless `checkCircuitBreaker()` latching until owner calls `resetCircuitBreaker()`.

Paired with a **zero-dependency Natural-Language Risk Policy Compiler** (`"cap trades at 200 USDT, max 3% drawdown, 50 bps slippage, 6h dead-man switch"` â†’ ABI calldata for selector `0x63b348a6`) and a **deterministic Multi-Signal Quantitative AI Engine** (EMA-9/21 crossover, Wilder RSI-14 guard, annualized realized volatility position sizing, 7-rail pre-flight filter, and on-chain `keccak256` `signalHash` reasoning commitments).

---

## Technical Architecture

| Layer | Files | Responsibilities |
|---|---|---|
| **Core Vault & Risk Rails** | `contracts/src/AegisTradingVault.sol` | Non-custodial custody, 7 atomic EVM risk rails, `O(24)` rolling ring buffer, proportional HWM drawdown breaker, `ReentrancyGuard`, `SafeTransferLib`, on-chain `signalHash` audit events. |
| **HashKey Chain V3 Quoter** | `contracts/src/HskSwapV3TwapQuoter.sol` | Real HashKey Chain HSKSwap V3 `observe()` TWAP + `slot0()` reference price quoter with `FullMath` 256-bit overflow-safe `sqrtPriceX96` valuation. |
| **Deterministic AI Agent** | `agent/{abi_codec,policy_parser,market_data,signals,run_agent}.mjs` | Zero-dep Ethereum Keccak-256 & ABI encoder, NL policy compiler (`0x63b348a6`), live Gate.io/KuCoin `HSK_USDT` + Mainnet 177 `slot0()` + Testnet 133 telemetry, EMA-9/21 + RSI-14 + vol sizing, `--dry-run` and `--live` CLI. |
| **Interactive Web App** | `web/{index.html,styles.css,app.js}` | Static zero-build dashboard live on GitHub Pages: live Testnet 133 & Mainnet 177 RPC telemetry, MetaMask HSK 133 wallet signer, NL Policy Compiler with live calldata output, Multi-Signal AI Engine, and 5-vector Adversarial Attack & Circuit-Breaker Simulator. |
| **Dynamic Demo Generator** | `scripts/build_demo_video.py` | Dynamically ingests `deployments.json` + live dashboard screenshots to render a broadcast-ready 90s 1080p MP4 with real explorer addresses and TX proofs. |

---

## Verified Test Matrix

| Suite | Command | Result | Scope & Security Coverage |
|---|---|---|---|
| **Foundry Unit & Adversarial** | `cd contracts && forge test -vv` | **26 / 26 PASS** | Happy-path buy/sell, HWM profit ratcheting, proportional HWM withdrawal scaling, emergency withdraw while paused+tripped+expired, rolling 24h midnight anti-double-spend (`test_15`), sandwich slippage revert, lying short-delivery router catch, zero-`minAmountOut` bypass prevention, drawdown breaker latch & post-trade atomic revert, reentrancy block, real Mainnet 177 V3 pool `slot0()`/`TWAP` quote check. |
| **Foundry Property Fuzzing** | `cd contracts && forge test -vv` | **4 / 4 PASS (4,000 runs)** | `testFuzz_26_PerTradeCapNeverBypassed`, `testFuzz_27_SlippageRailNeverBypassed`, `testFuzz_28_SolvencyAndOwnerWithdrawInvariant`, `testFuzz_29_DrawdownBreakerInvariant` (`1,000` runs each). |
| **AI Agent & Live RPC Suite** | `node agent/test_agent.mjs` | **12 / 12 PASS** | Pure-JS Keccak-256 verified byte-for-byte vs Foundry `cast sig` (`0x63b348a6`, `0xfed5be5e`, `0x2a755041`, `0x3defb962`, `0xd2522baa`, `0x3850c7bd`), NL policy parser bounds & ABI encoding, EMA/RSI/Vol signal math, live Gate.io + Mainnet 177 + Testnet 133 RPC dry-run. |
| **HashKey Chain Fork Sims** | `forge script script/DeployAegis.s.sol` | **2 / 2 PASS** | Testnet `133` live fork (`7,580,341` gas â‰ˆ `0.01516 HSK`: deploy + guarded swap + crash breaker trip + owner withdrawal while tripped + reset) & Mainnet `177` live fork wired to live HSKSwap V3. |

---

## Deployment Addresses & On-Chain TX Proofs (`deployments.json`)

### HashKey Chain Mainnet (`Chain ID 177`) â€” Live Verified HSKSwap V3 Targets
- **RPC:** `https://mainnet.hsk.xyz` Â· **Explorer:** `https://hashkey.blockscout.com`
- **HSKSwap V3 Router (`exactInputSingle` `0x414bf389`):** `0x1f3858C46F8F6fE76260b8208995D228C5cddc64`
- **HSKSwap V3 Factory:** `0xD136e36610f35E0Cc3cAd40de858c151f2AA65D4`
- **WHSK / USDT 0.05% Pool:** `0xEB33d6666dd2359cB1BF6Ea6D72286Cc1b4a778A`
- **WHSK (18 dec):** `0xB210D2120d57b758EE163cFfb43e73728c471Cf1`
- **USDT (6 dec):** `0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029`

### HashKey Chain Testnet (`Chain ID 133`) â€” DEPLOYED LIVE ON-CHAIN (`20/20` TXs CONFIRMED)
- **RPC:** `https://testnet.hsk.xyz` Â· **Explorer:** `https://testnet-explorer.hskchain.net`
- **Deployer Address:** `0xC5c12d8411C0E1a7612340F0CBb76036Bfd02C4F` Â· **Total Deploy + Proof Gas:** `7,580,341` gas (`2026-11-30T03:26:12Z`)
- **Live Deployed Contract Addresses (`Chain 133`):**
  - **`AegisTradingVault`:** [`0x6B8E39bB9deDe49F1D7dB3fC9ed51602abaA6691`](https://testnet-explorer.hskchain.net/address/0x6B8E39bB9deDe49F1D7dB3fC9ed51602abaA6691)
  - **`MockHskSwapRouter` (`0x414bf389`):** [`0x4cb15E52aE499eB7d95aCE51B131bd56dB1E177c`](https://testnet-explorer.hskchain.net/address/0x4cb15E52aE499eB7d95aCE51B131bd56dB1E177c)
  - **`MockUSDT` (6 dec):** [`0x9C825F73410E3eeB8a08CA39fA10EB6125188c0e`](https://testnet-explorer.hskchain.net/address/0x9C825F73410E3eeB8a08CA39fA10EB6125188c0e)
  - **`MockWHSK` (18 dec):** [`0xa432C8dDf9FA971D09aB3D409fcf284f741967fB`](https://testnet-explorer.hskchain.net/address/0xa432C8dDf9FA971D09aB3D409fcf284f741967fB)
- **Live Confirmed Explorer Proof Transactions (`testnet-explorer.hskchain.net`):**
  - **Deploy `AegisTradingVault`:** [`0xa74fd5072aec64ec0ffd31b4c3d3f268df3bd97a8d90774c89948b0187cc1cd9`](https://testnet-explorer.hskchain.net/tx/0xa74fd5072aec64ec0ffd31b4c3d3f268df3bd97a8d90774c89948b0187cc1cd9)
  - **Deploy `MockHskSwapRouter` (`0x414bf389`):** [`0x82b9b5032d19bae88eaac1771eccfb04ba7e11ca744b4fe937e0b485812439e1`](https://testnet-explorer.hskchain.net/tx/0x82b9b5032d19bae88eaac1771eccfb04ba7e11ca744b4fe937e0b485812439e1)
  - **Deposit `5,000 mUSDT` into Vault:** [`0x94aec98224318f419613e44ad69e178843296c98498b17a4d846f88a080f78e8`](https://testnet-explorer.hskchain.net/tx/0x94aec98224318f419613e44ad69e178843296c98498b17a4d846f88a080f78e8)
  - **AI Agent `executeGuardedSwap` (`4,987.5 WHSK` received):** [`0x30f932a86e930ead90c3a38f801187717a0f3ad45b6365944824286a2a525686`](https://testnet-explorer.hskchain.net/tx/0x30f932a86e930ead90c3a38f801187717a0f3ad45b6365944824286a2a525686)
  - **Drawdown Circuit Breaker Tripped (`checkCircuitBreaker`):** [`0x1ef3d966e7e7dd7f9efc3383213ce74c73275fc7df819877a645f9bd014473e5`](https://testnet-explorer.hskchain.net/tx/0x1ef3d966e7e7dd7f9efc3383213ce74c73275fc7df819877a645f9bd014473e5)
  - **Non-Custodial Owner Withdrawal While Tripped (`100 mUSDT`):** [`0xcd85bb4fb1987c612afc35625cb1cec2399febc633aab6cd8277751b2c97f383`](https://testnet-explorer.hskchain.net/tx/0xcd85bb4fb1987c612afc35625cb1cec2399febc633aab6cd8277751b2c97f383)
  - **Owner `resetCircuitBreaker()`:** [`0xc838e0265d1be6177279c26e24ca799e977177fe78710a6ebd95242214598e8e`](https://testnet-explorer.hskchain.net/tx/0xc838e0265d1be6177279c26e24ca799e977177fe78710a6ebd95242214598e8e)

---

## Broadcast Demo Video (`demo/aegis_hsk_demo_90s.mp4`)

- **Generator:** `python scripts/build_demo_video.py` (dynamically reads `deployments.json` + captures live `https://ngominhtam1998.github.io/aegis-hsk/` screenshots)
- **Format:** `1920Ã—1080` Â· `30fps` Â· `H.264 High yuv420p bt709` / `AAC 48kHz stereo` Â· `+faststart` Â· 2-pass linear `-14.0 Â± 0.5 LUFS` Â· Peak `<= -1.0 dBFS`
- **Verified Render Telemetry:** `89.50s` (`2,685` frames @ `30fps`) Â· `26.13 MiB` Â· `1920Ã—1080` `h264` High `yuv420p` `bt709` / `aac 48kHz` stereo Â· `|video_dur - audio_dur| = 0.0000s` Â· `-14.0 LUFS` integrated Â· `-1.4 dBFS` true peak Â· Frame 0 bright & sharp (`demo/qa/frame0.jpg`) + 9-panel visual QA verified (`demo/qa/contact_sheet.jpg`).
