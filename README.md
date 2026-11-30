# AegisHSK — Non-Custodial Risk-Guarded AI Trading Agent on HashKey Chain

> **DoraHacks `HSK Chain Horizon Hackathon · Seoul` — Track 1: `AI Agent Trading`**
>
> Institutional-grade EVM risk rails for autonomous AI trading agents on **HashKey Chain** (`Testnet 133` & `Mainnet 177`). Custody never leaves the user's vault; even a hallucinating, prompt-injected, or sandwiched AI signer **cannot drain funds or breach risk bounds**.

---

## The Problem

Today's AI trading agents force users into an unacceptable choice: either hand raw private keys to an autonomous bot (where one hallucination, prompt injection, thin-pool sandwich, or runaway loop drains 100% of capital in a single block) or keep every trade manual.

## The Solution: `AegisTradingVault` + Deterministic Multi-Signal Agent

**AegisHSK** separates **custody & risk governance** (`owner`) from **trade execution** (`agent`) inside an atomic Solidity vault on HashKey Chain. Every swap executed by the AI agent must pass **7 atomic EVM Risk Rails** in the same transaction — otherwise the EVM reverts cleanly and leaves user capital untouched.

```mermaid
flowchart LR
    Owner["Owner Wallet<br/>(100% Custody)"] -->|"deposit / withdraw / pause<br/>setPolicy() / resetBreaker()"| Vault["AegisTradingVault.sol<br/>(7 Atomic EVM Risk Rails)"]
    NL["Natural-Language Policy<br/>'cap trades $200, 3% DD, 50bps slip'"] -->|"ABI Compiler (0x63b348a6)"| Owner

    Feed["Zero-Cost Market Feeds<br/>Gate.io / KuCoin HSK-USDT<br/>+ Mainnet HSKSwap V3 slot0()"] --> Agent["Deterministic AI Engine<br/>EMA-9/21 · RSI-14 · Realized Vol<br/>Pre-Flight Risk Check"]
    Agent -->|"executeGuardedSwap(..., signalHash)"| Vault

    Vault -->|"1. Pause & Breaker Latch<br/>2. Dead-Man Switch TTL<br/>3. Router & Token Allowlist<br/>4. Per-Trade Cap<br/>5. Rolling 24h Ring Buffer<br/>6. Quoter Slippage & Balance Delta<br/>7. Pre/Post High-Water-Mark Drawdown"| Quoter["HskSwapV3TwapQuoter<br/>(TWAP observe() + slot0())"]
    Vault -->|"exactInputSingle (0x414bf389)<br/>recipient = address(this) hardcoded"| DEX["HSKSwap V3 Router<br/>(Mainnet 177 / Testnet 133)"]
    DEX -->|"Actual Token Delta Verified"| Vault
```

---

## 7 Atomic On-Chain EVM Risk Rails (`contracts/src/AegisTradingVault.sol`)

| # | Risk Rail | On-Chain Enforcement Mechanism | Revert Error |
|---|---|---|---|
| **1** | **Instant Emergency Kill-Switch** | Owner calls `pause()` to freeze all AI trading in 1 tx while `withdraw()` & `emergencyWithdrawAll()` remain **100% unlocked**. | `VaultPaused()` |
| **2** | **Dead-Man Switch & Cooldown** | Enforces `block.timestamp <= lastHeartbeat + heartbeatTTL` + optional `minTradeInterval` cooldown to stop runaway loops if monitoring dies. | `HeartbeatExpired(...)` / `TradeCooldownActive(...)` |
| **3** | **Strict Allowlists & Hardcoded Recipient** | Only owner-approved routers and ERC-20 tokens allowed; zero arbitrary calls; `recipient: address(this)` hardcoded; residual ERC-20 approval cleared to `0` after every swap. | `RouterNotAllowed(...)` / `TokenNotAllowed(...)` |
| **4** | **Per-Trade Notional Cap** | Converts input amount to `quoteAsset` (USDT) via on-chain reference quoter and enforces `tradeNotional <= maxTradeNotional`. | `TradeCapExceeded(...)` |
| **5** | **True Rolling 24h Volume Cap** | Fixed O(24) circular ring buffer of hourly buckets (`VolumeBucket[24]`) — **immune to midnight UTC double-spend exploits** (verified by `test_15`). | `DailyVolumeCapExceeded(...)` |
| **6** | **Reference Quoter Slippage & Balance-Delta Guard** | Queries `IAegisPriceQuoter` (`HskSwapV3TwapQuoter` on Mainnet / `MockHskSwapRouter` on Testnet), enforces `max(params.minAmountOut, policyMinOut)`, and checks real `balanceAfter - balanceBefore` to catch lying/fee-on-transfer routers. | `SlippageExceeded(...)` |
| **7** | **High-Water-Mark Drawdown Circuit Breaker** | Tracks portfolio NAV across all allowlisted tokens, scales HWM proportionally on owner withdrawals (zero false trips), enforces drawdown pre- and post-trade, and allows permissionless `checkCircuitBreaker()` latching until owner calls `resetCircuitBreaker()`. | `DrawdownLimitBreached(...)` / `CircuitBreakerTripped()` |

---

## Verified Test Results

### 1. Smart Contracts — Foundry (`forge test -vv`)
- **30 / 30 PASS** (`0 failed, 0 skipped` in ~325ms):
  - **26 unit & adversarial tests**: happy-path buy/sell, HWM profit ratcheting, proportional HWM scaling on owner withdraw, emergency withdraw while paused+tripped+expired, per-trade cap, rolling 24h window expiry, midnight-boundary anti-double-spend, sandwich slippage revert, lying short-delivery router catch, zero `minAmountOut` agent bypass prevention, drawdown breaker latch & post-trade atomic revert, compromised-agent reentrancy block, real HashKey Chain Mainnet V3 pool `slot0()` / TWAP quote accuracy.
  - **4 × 1,000-run fuzz tests (4,000 fuzz runs)**: per-trade cap invariance, slippage floor invariance, multi-swap solvency + owner withdrawal invariance, and randomized price-crash drawdown breaker invariance.

### 2. Zero-Cost Multi-Signal AI Agent — Node.js v24 (`node agent/test_agent.mjs`)
- **12 / 12 PASS**:
  - Pure-JS Ethereum Keccak-256 verified byte-for-byte against Foundry `cast sig` selectors (`0x63b348a6`, `0xfed5be5e`, `0x2a755041`, `0x3defb962`, `0xd2522baa`, `0x3850c7bd`).
  - Natural-language Risk Policy Compiler (`"cap trades at 200 USDT, max 3% drawdown, 50 bps slippage, 6h dead-man switch"` → validated Solidity `RiskPolicy` + ready-to-sign ABI calldata).
  - Multi-signal quantitative engine: EMA-9/EMA-21 trend crossover, Wilder RSI-14 mean-reversion guard, annualized realized volatility position sizing, 7-rail pre-flight filter, cryptographic `signalHash` audit commitment.
  - Live end-to-end dry-run fetching real Gate.io `HSK_USDT` 15m candles, live HashKey Chain Mainnet `WHSK/USDT` V3 pool `slot0()`, and live Testnet Chain 133 block/gas telemetry.

### 3. Live HashKey Chain Fork Simulations
- **Testnet (Chain ID `133`, `https://testnet.hsk.xyz`)**: `DeployAegis.s.sol` fork simulation **PASS** (`7,580,341` gas ≈ `0.01516 HSK`) — deploys vault + mock HSKSwap pool, executes guarded swap, trips drawdown circuit breaker, proves owner withdrawal works while tripped, and resets vault.
- **Mainnet (Chain ID `177`, `https://mainnet.hsk.xyz`)**: `DeployAegis.s.sol` fork simulation **PASS** — deploys `HskSwapV3TwapQuoter` + `AegisTradingVault` wired directly to live verified HSKSwap V3 contracts.

---

## HashKey Chain Network & Contract Registry (`deployments.json`)

### HashKey Chain Mainnet (`Chain ID 177`) — Live Verified HSKSwap V3
- **RPC**: `https://mainnet.hsk.xyz` · **Explorer**: `https://hashkey.blockscout.com`
- **HSKSwap V3 Router (`exactInputSingle` selector `0x414bf389`)**: `0x1f3858C46F8F6fE76260b8208995D228C5cddc64`
- **HSKSwap V3 Factory**: `0xD136e36610f35E0Cc3cAd40de858c151f2AA65D4`
- **WHSK / USDT 0.05% Pool**: `0xEB33d6666dd2359cB1BF6Ea6D72286Cc1b4a778A`
- **WHSK (18 dec)**: `0xB210D2120d57b758EE163cFfb43e73728c471Cf1`
- **USDT (6 dec)**: `0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029`

### HashKey Chain Testnet (`Chain ID 133`) — **DEPLOYED LIVE ON-CHAIN (`2026-11-30`)**
- **RPC**: `https://testnet.hsk.xyz` · **Explorer**: `https://testnet-explorer.hskchain.net`
- **Live Web App**: https://ngominhtam1998.github.io/aegis-hsk/
- **Deployer Address**: [`0xC5c12d8411C0E1a7612340F0CBb76036Bfd02C4F`](https://testnet-explorer.hskchain.net/address/0xC5c12d8411C0E1a7612340F0CBb76036Bfd02C4F)
- **`AegisTradingVault`**: [`0x6B8E39bB9deDe49F1D7dB3fC9ed51602abaA6691`](https://testnet-explorer.hskchain.net/address/0x6B8E39bB9deDe49F1D7dB3fC9ed51602abaA6691) ([Deploy TX](https://testnet-explorer.hskchain.net/tx/0xa74fd5072aec64ec0ffd31b4c3d3f268df3bd97a8d90774c89948b0187cc1cd9))
- **`MockHskSwapRouter` (`0x414bf389`)**: [`0x4cb15E52aE499eB7d95aCE51B131bd56dB1E177c`](https://testnet-explorer.hskchain.net/address/0x4cb15E52aE499eB7d95aCE51B131bd56dB1E177c) ([Deploy TX](https://testnet-explorer.hskchain.net/tx/0x82b9b5032d19bae88eaac1771eccfb04ba7e11ca744b4fe937e0b485812439e1))
- **`MockUSDT`**: [`0x9C825F73410E3eeB8a08CA39fA10EB6125188c0e`](https://testnet-explorer.hskchain.net/address/0x9C825F73410E3eeB8a08CA39fA10EB6125188c0e) · **`MockWHSK`**: [`0xa432C8dDf9FA971D09aB3D409fcf284f741967fB`](https://testnet-explorer.hskchain.net/address/0xa432C8dDf9FA971D09aB3D409fcf284f741967fB)
- **Live On-Chain Proof Transactions (20/20 Confirmed):**
  - Vault `deposit(5,000 mUSDT)`: [`0x94aec9...0f78e8`](https://testnet-explorer.hskchain.net/tx/0x94aec98224318f419613e44ad69e178843296c98498b17a4d846f88a080f78e8)
  - AI Agent `executeGuardedSwap` (`4,987.5 WHSK` received): [`0x30f932...525686`](https://testnet-explorer.hskchain.net/tx/0x30f932a86e930ead90c3a38f801187717a0f3ad45b6365944824286a2a525686)
  - Drawdown Circuit Breaker Latched (`checkCircuitBreaker`): [`0x1ef3d9...14473e5`](https://testnet-explorer.hskchain.net/tx/0x1ef3d966e7e7dd7f9efc3383213ce74c73275fc7df819877a645f9bd014473e5)
  - Owner Sovereignty `withdraw(100 mUSDT)` While Tripped: [`0xcd85bb...c97f383`](https://testnet-explorer.hskchain.net/tx/0xcd85bb4fb1987c612afc35625cb1cec2399febc633aab6cd8277751b2c97f383)
  - Owner `resetCircuitBreaker`: [`0xc838e0...4598e8e`](https://testnet-explorer.hskchain.net/tx/0xc838e0265d1be6177279c26e24ca799e977177fe78710a6ebd95242214598e8e)

---

## Quick Start

```bash
# 1. Run all 30 Foundry smart-contract tests (incl. 4,000 fuzz runs)
cd contracts && forge test -vv

# 2. Run all 12 AI agent unit & live RPC integration tests
node agent/test_agent.mjs

# 3. Run live zero-cost AI trading cycle (fetches live HSK/USDT + HSK Chain 133/177 RPCs)
node agent/run_agent.mjs --dry-run --policy "cap trades at 200 USDT, max daily volume 1200 USDT, max 3% drawdown, 50 bps slippage, 6h dead-man switch"

# 4. Deploy live to HashKey Chain Testnet (133) after funding 0xC5c12d8411C0E1a7612340F0CBb76036Bfd02C4F via faucet
powershell -File scripts/deploy_testnet.ps1

# 5. Open Interactive Web Dashboard (static — zero build step, GitHub Pages ready)
npx serve .
# Visit http://localhost:3000/web/
```

---

## Repository Layout

```text
aegis-hsk/
├── contracts/
│   ├── foundry.toml
│   ├── src/
│   │   ├── AegisTradingVault.sol        # Core non-custodial vault + 7 atomic EVM risk rails
│   │   ├── HskSwapV3TwapQuoter.sol      # Real HashKey Chain V3 TWAP & slot0 reference quoter
│   │   ├── interfaces/                  # IERC20Minimal + SafeTransferLib + IHskSwapRouter (0x414bf389)
│   │   └── mocks/                       # MockERC20 + deterministic MockHskSwapRouter for Testnet 133
│   ├── test/AegisTradingVault.t.sol     # 30 Foundry tests (26 unit/adversarial + 4x1,000 fuzz)
│   └── script/DeployAegis.s.sol         # Dual-network Testnet (133) & Mainnet (177) deploy + proof script
├── agent/
│   ├── abi_codec.mjs                    # Zero-dep Ethereum Keccak-256 + EVM ABI codec
│   ├── policy_parser.mjs                # Natural-language risk policy -> Solidity setPolicy() calldata
│   ├── market_data.mjs                  # Live Gate.io / KuCoin HSK-USDT + HSK Chain 133 & 177 RPCs
│   ├── signals.mjs                      # EMA-9/21, Wilder RSI-14, Realized Vol sizing & 7-rail preflight
│   ├── run_agent.mjs                    # Autonomous --dry-run & --live testnet execution CLI
│   └── test_agent.mjs                   # 12 automated agent verification tests
├── web/                                 # Zero-build static dashboard (GitHub Pages ready)
│   ├── index.html
│   ├── styles.css
│   └── app.js                           # Live HSK RPCs, MetaMask, NL Policy Compiler, Attack Simulator
├── scripts/deploy_testnet.ps1           # 1-click Testnet 133 broadcast script
├── deployments.json                     # Testnet 133 & Mainnet 177 contract registry
└── index.html                           # GitHub Pages root redirect -> ./web/
```

## License

MIT
