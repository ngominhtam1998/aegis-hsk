// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {AegisTradingVault} from "../src/AegisTradingVault.sol";
import {HskSwapV3TwapQuoter} from "../src/HskSwapV3TwapQuoter.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockHskSwapRouter} from "../src/mocks/MockHskSwapRouter.sol";

/// @title DeployAegis
/// @notice Deploys AegisHSK onto HashKey Chain Testnet (133) with deterministic MockHskSwapRouter + live demo proofs,
///         OR deploys production AegisTradingVault + HskSwapV3TwapQuoter on HashKey Chain Mainnet (177).
contract DeployAegis is Script {
    // Verified HashKey Chain Mainnet (177) addresses
    address constant MAINNET_WHSK = 0xB210D2120d57b758EE163cFfb43e73728c471Cf1;
    address constant MAINNET_USDT = 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029;
    address constant MAINNET_HSKSWAP_ROUTER = 0x1f3858C46F8F6fE76260b8208995D228C5cddc64;
    address constant MAINNET_WHSK_USDT_POOL = 0xEB33d6666dd2359cB1BF6Ea6D72286Cc1b4a778A;

    function run() external {
        uint256 pk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(pk);
        address agentAddr = vm.envOr("AGENT_ADDRESS", deployer);

        console2.log("=== AegisHSK Deployment ===");
        console2.log("Chain ID:", block.chainid);
        console2.log("Deployer/Owner:", deployer);
        console2.log("AI Agent Signer:", agentAddr);

        vm.startBroadcast(pk);

        if (block.chainid == 177) {
            // Production HashKey Chain Mainnet deployment wired to live HSKSwap V3
            HskSwapV3TwapQuoter quoter = new HskSwapV3TwapQuoter(MAINNET_USDT, 300);
            quoter.setPool(MAINNET_WHSK, MAINNET_WHSK_USDT_POOL);

            AegisTradingVault.RiskPolicy memory policy = AegisTradingVault.RiskPolicy({
                maxTradeNotional: 250e6,   // $250 USDT max per trade
                maxDailyVolume: 1_000e6,   // $1,000 USDT rolling 24h cap
                maxDrawdownBps: 500,       // 5.00% hard drawdown breaker
                maxSlippageBps: 100,       // 1.00% max slippage vs HSKSwap V3 TWAP
                heartbeatTTL: 21_600,      // 6h dead-man switch
                minTradeInterval: 60       // 60s trade cooldown
            });

            AegisTradingVault vault = new AegisTradingVault(
                deployer,
                agentAddr,
                MAINNET_USDT,
                address(quoter),
                policy
            );
            vault.setTokenAllowed(MAINNET_WHSK, true);
            vault.setRouterAllowed(MAINNET_HSKSWAP_ROUTER, true);

            console2.log("HskSwapV3TwapQuoter:", address(quoter));
            console2.log("AegisTradingVault:", address(vault));
        } else {
            // HashKey Chain Testnet (133) / local Anvil deployment with deterministic HSKSwap V3 mock pool
            MockERC20 usdt = new MockERC20("Tether USD (HSK Testnet)", "mUSDT", 6);
            MockERC20 whsk = new MockERC20("Wrapped HSK (Testnet)", "mWHSK", 18);
            MockHskSwapRouter router = new MockHskSwapRouter(address(usdt), 6);

            // Seed initial reference price matching live Mainnet HSK ($0.10 / WHSK) + 0.25% swap spread
            router.setPriceE18(address(whsk), 0.10e18);
            router.setSimulatedSlippageBps(25);

            // Fund router liquidity
            usdt.mint(address(router), 1_000_000e6);
            whsk.mint(address(router), 10_000_000e18);

            // Mint initial capital to owner
            usdt.mint(deployer, 10_000e6);
            whsk.mint(deployer, 50_000e18);

            AegisTradingVault.RiskPolicy memory policy = AegisTradingVault.RiskPolicy({
                maxTradeNotional: 500e6,   // $500 USDT max per trade
                maxDailyVolume: 2_000e6,   // $2,000 USDT rolling 24h cap
                maxDrawdownBps: 500,       // 5.00% hard drawdown circuit breaker
                maxSlippageBps: 100,       // 1.00% max slippage vs reference quoter
                heartbeatTTL: 21_600,      // 6h dead-man switch
                minTradeInterval: 0        // 0s for testnet demo responsiveness
            });

            AegisTradingVault vault = new AegisTradingVault(
                deployer,
                agentAddr,
                address(usdt),
                address(router),
                policy
            );

            vault.setTokenAllowed(address(whsk), true);
            vault.setRouterAllowed(address(router), true);

            // Deposit $5,000 mUSDT into the non-custodial vault
            usdt.approve(address(vault), 5_000e6);
            vault.deposit(address(usdt), 5_000e6);

            // Execute 1 live guarded AI swap ($500 mUSDT -> mWHSK) if deployer == agentAddr
            if (agentAddr == deployer) {
                bytes32 signalHash = keccak256("AegisHSK:EMA_BULLISH_RSI_42:BUY_WHSK:500USDT");
                uint256 out = vault.executeGuardedSwap(
                    AegisTradingVault.GuardedSwapParams({
                        router: address(router),
                        tokenIn: address(usdt),
                        tokenOut: address(whsk),
                        fee: 500,
                        amountIn: 500e6,
                        minAmountOut: 0,
                        deadline: block.timestamp + 600,
                        signalHash: signalHash
                    })
                );
                console2.log("Live Guarded Swap #1 executed! WHSK received:", out);

                // Demonstrate live circuit-breaker trip on 60% simulated WHSK crash & recovery
                router.setPriceE18(address(whsk), 0.04e18);
                bool tripped = vault.checkCircuitBreaker();
                console2.log("Live Circuit Breaker Tripped:", tripped);

                // Demonstrate owner non-custodial withdrawal ALWAYS works even while tripped!
                vault.withdraw(address(usdt), 100e6, deployer);
                console2.log("Live Owner Withdrawal While Tripped: 100 mUSDT OK");

                // Restore price & reset breaker so deployed vault is live and healthy for dashboard/agent
                router.setPriceE18(address(whsk), 0.10e18);
                vault.resetCircuitBreaker();
            }

            console2.log("MockUSDT:", address(usdt));
            console2.log("MockWHSK:", address(whsk));
            console2.log("MockHskSwapRouter:", address(router));
            console2.log("AegisTradingVault:", address(vault));
            console2.log("Vault Live NAV (mUSDT 6-dec):", vault.totalNav());
        }

        vm.stopBroadcast();
    }
}
