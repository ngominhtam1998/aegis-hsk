// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {AegisTradingVault} from "../src/AegisTradingVault.sol";
import {HskSwapV3TwapQuoter} from "../src/HskSwapV3TwapQuoter.sol";
import {IHskSwapRouter, IHskSwapV3Pool} from "../src/interfaces/IHskSwapRouter.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockHskSwapRouter} from "../src/mocks/MockHskSwapRouter.sol";

/// @dev Adversarial router that tries to reenter the vault during swap execution.
contract ReentrantRouter is IHskSwapRouter {
    AegisTradingVault public vault;
    address public tokenIn;
    address public tokenOut;

    constructor(AegisTradingVault _vault, address _tokenIn, address _tokenOut) {
        vault = _vault;
        tokenIn = _tokenIn;
        tokenOut = _tokenOut;
    }

    function exactInputSingle(ExactInputSingleParams calldata) external payable override returns (uint256) {
        vault.executeGuardedSwap(
            AegisTradingVault.GuardedSwapParams({
                router: address(this),
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                fee: 500,
                amountIn: 1e6,
                minAmountOut: 0,
                deadline: block.timestamp + 60,
                signalHash: bytes32(uint256(1))
            })
        );
        return 0;
    }
}

/// @dev Mock HSKSwap V3 pool matching exact HashKey Chain Mainnet slot0 & TWAP observe() behavior.
contract MockV3Pool is IHskSwapV3Pool {
    address public immutable override token0;
    address public immutable override token1;
    uint24 public immutable override fee;
    uint160 public sqrtPriceX96;
    int24 public tick;
    uint16 public obsCardinality;
    int24 public twapTick;

    constructor(address _t0, address _t1, uint24 _fee, uint160 _sqrtPriceX96, int24 _tick) {
        token0 = _t0;
        token1 = _t1;
        fee = _fee;
        sqrtPriceX96 = _sqrtPriceX96;
        tick = _tick;
        obsCardinality = 1;
        twapTick = _tick;
    }

    function setTwap(uint16 cardinality, int24 _twapTick) external {
        obsCardinality = cardinality;
        twapTick = _twapTick;
    }

    function slot0() external view override returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (sqrtPriceX96, tick, 0, obsCardinality, obsCardinality, 0, true);
    }

    function observe(uint32[] calldata secondsAgos)
        external
        view
        override
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s)
    {
        require(obsCardinality > 1, "OLD");
        tickCumulatives = new int56[](secondsAgos.length);
        secondsPerLiquidityCumulativeX128s = new uint160[](secondsAgos.length);
        int56 window = int56(uint56(secondsAgos[0] - secondsAgos[1]));
        tickCumulatives[0] = 0;
        tickCumulatives[1] = int56(twapTick) * window;
    }
}

contract AegisTradingVaultTest is Test {
    address owner = address(0xA11CE);
    address agent = address(0xB0B);
    address attacker = address(0xBAD);

    MockERC20 usdt;
    MockERC20 whsk;
    MockERC20 scamToken;
    MockHskSwapRouter router;
    AegisTradingVault vault;

    AegisTradingVault.RiskPolicy defaultPolicy;

    function setUp() public {
        vm.warp(1_735_000_000); // Realistic Unix timestamp

        usdt = new MockERC20("Tether USD", "USDT", 6);
        whsk = new MockERC20("Wrapped HSK", "WHSK", 18);
        scamToken = new MockERC20("Rug Token", "RUG", 18);

        router = new MockHskSwapRouter(address(usdt), 6);
        router.setPriceE18(address(whsk), 0.10e18); // $0.10 / WHSK (matches live HashKey Mainnet)
        router.setSimulatedSlippageBps(20); // 0.20% execution fee/slippage

        // Fund router liquidity
        usdt.mint(address(router), 5_000_000e6);
        whsk.mint(address(router), 50_000_000e18);

        // Fund owner
        usdt.mint(owner, 100_000e6);
        whsk.mint(owner, 1_000_000e18);

        defaultPolicy = AegisTradingVault.RiskPolicy({
            maxTradeNotional: 500e6,  // $500 max per trade
            maxDailyVolume: 1_500e6,  // $1,500 rolling 24h volume cap
            maxDrawdownBps: 500,      // 5.00% hard drawdown limit
            maxSlippageBps: 100,      // 1.00% max slippage
            heartbeatTTL: 21_600,     // 6 hours dead-man switch
            minTradeInterval: 60      // 60 seconds cooldown
        });

        vm.startPrank(owner);
        vault = new AegisTradingVault(owner, agent, address(usdt), address(router), defaultPolicy);
        vault.setTokenAllowed(address(whsk), true);
        vault.setRouterAllowed(address(router), true);

        usdt.approve(address(vault), 10_000e6);
        vault.deposit(address(usdt), 10_000e6);
        vm.stopPrank();
    }

    function _swapParams(address tokenIn, address tokenOut, uint256 amountIn)
        internal
        view
        returns (AegisTradingVault.GuardedSwapParams memory)
    {
        return AegisTradingVault.GuardedSwapParams({
            router: address(router),
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            fee: 500,
            amountIn: amountIn,
            minAmountOut: 0,
            deadline: block.timestamp + 300,
            signalHash: keccak256("signal:ema_cross_bullish")
        });
    }

    // =========================================================================
    // 1. Core Custody & Happy-Path Guarded Execution
    // =========================================================================

    function test_01_InitialStateAndSnapshot() public view {
        (
            uint256 nav,
            uint256 hwm,
            uint256 dd,
            uint256 vol24h,
            uint256 hbExp,
            bool isPaused,
            bool isTripped,
            uint256 trades
        ) = vault.getVaultSnapshot();

        assertEq(nav, 10_000e6);
        assertEq(hwm, 10_000e6);
        assertEq(dd, 0);
        assertEq(vol24h, 0);
        assertEq(hbExp, block.timestamp + 21_600);
        assertFalse(isPaused);
        assertFalse(isTripped);
        assertEq(trades, 0);
    }

    function test_02_GuardedSwapHappyPathBuyAndSell() public {
        // Buy WHSK with $400 USDT -> expects ~3,992 WHSK (0.20% slippage)
        vm.prank(agent);
        uint256 whskOut = vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 400e6));

        assertEq(whskOut, 3_992e18);
        assertEq(whsk.balanceOf(address(vault)), 3_992e18);
        assertEq(usdt.balanceOf(address(vault)), 9_600e6);
        assertEq(vault.rollingVolume24h(), 400e6);
        assertEq(vault.totalTradesExecuted(), 1);
        // Residual allowance must be strictly 0
        assertEq(usdt.allowance(address(vault), address(router)), 0);

        // Advance past 60s cooldown, sell 2,000 WHSK ($200 notional) back to USDT
        vm.warp(block.timestamp + 61);
        vm.prank(agent);
        uint256 usdtOut = vault.executeGuardedSwap(_swapParams(address(whsk), address(usdt), 2_000e18));

        assertEq(usdtOut, 199_600_000); // $199.60 USDT
        assertEq(vault.rollingVolume24h(), 600e6);
        assertEq(vault.totalTradesExecuted(), 2);
        assertEq(whsk.allowance(address(vault), address(router)), 0);
    }

    function test_03_ProfitUpdatesHighWaterMark() public {
        vm.prank(agent);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 500e6));

        // WHSK pumps +40% ($0.10 -> $0.14)
        router.setPriceE18(address(whsk), 0.14e18);
        assertGt(vault.totalNav(), 10_190e6);

        vm.warp(block.timestamp + 61);
        vm.prank(agent);
        vault.executeGuardedSwap(_swapParams(address(whsk), address(usdt), 1_000e18));

        assertGt(vault.highWaterMarkNav(), 10_190e6);
        assertEq(vault.currentDrawdownBps(), 0);
    }

    // =========================================================================
    // 2. Access Control & Non-Custodial Guarantees
    // =========================================================================

    function test_04_RevertIfNonAgentExecutesSwap() public {
        vm.prank(attacker);
        vm.expectRevert(AegisTradingVault.OnlyAgent.selector);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));

        // Even owner cannot masquerade as agent
        vm.prank(owner);
        vm.expectRevert(AegisTradingVault.OnlyAgent.selector);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));
    }

    function test_05_RevertIfAgentTriesToWithdrawOrChangePolicy() public {
        vm.startPrank(agent);
        vm.expectRevert(AegisTradingVault.OnlyOwner.selector);
        vault.withdraw(address(usdt), 100e6, agent);

        vm.expectRevert(AegisTradingVault.OnlyOwner.selector);
        vault.emergencyWithdrawAll(agent);

        vm.expectRevert(AegisTradingVault.OnlyOwner.selector);
        vault.setPolicy(defaultPolicy);

        vm.expectRevert(AegisTradingVault.OnlyOwner.selector);
        vault.setRouterAllowed(attacker, true);

        vm.expectRevert(AegisTradingVault.OnlyOwner.selector);
        vault.setTokenAllowed(address(scamToken), true);
        vm.stopPrank();
    }

    function test_06_OwnerWithdrawScalesHighWaterMarkWithoutFalseBreaker() public {
        // Owner withdraws 50% ($5,000 USDT)
        vm.prank(owner);
        vault.withdraw(address(usdt), 5_000e6, owner);

        assertEq(vault.totalNav(), 5_000e6);
        assertEq(vault.highWaterMarkNav(), 5_000e6);
        assertEq(vault.currentDrawdownBps(), 0);
        assertFalse(vault.checkCircuitBreaker());

        // Agent can still trade cleanly
        vm.prank(agent);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 200e6));
        assertEq(vault.totalTradesExecuted(), 1);
    }

    function test_07_OwnerCanEmergencyWithdrawWhilePausedAndTripped() public {
        // Buy WHSK, crash WHSK, trip circuit breaker, pause vault, expire heartbeat
        vm.prank(agent);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 500e6));
        router.setPriceE18(address(whsk), 0.01e18);
        vault.checkCircuitBreaker();
        vm.prank(owner);
        vault.pause();
        vm.warp(block.timestamp + 100_000);

        uint256 ownerUsdtBefore = usdt.balanceOf(owner);
        uint256 ownerWhskBefore = whsk.balanceOf(owner);

        vm.prank(owner);
        vault.emergencyWithdrawAll(owner);

        assertEq(usdt.balanceOf(address(vault)), 0);
        assertEq(whsk.balanceOf(address(vault)), 0);
        assertEq(usdt.balanceOf(owner) - ownerUsdtBefore, 9_500e6);
        assertGt(whsk.balanceOf(owner) - ownerWhskBefore, 4_900e18);
        assertEq(vault.highWaterMarkNav(), 0);
    }

    // =========================================================================
    // 3. Risk Rail 1: Pause Kill-Switch
    // =========================================================================

    function test_08_RevertWhenPausedAndResumeAfterUnpause() public {
        vm.prank(owner);
        vault.pause();

        vm.prank(agent);
        vm.expectRevert(AegisTradingVault.VaultPaused.selector);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));

        vm.prank(owner);
        vault.unpause();

        vm.prank(agent);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));
        assertEq(vault.totalTradesExecuted(), 1);
    }

    // =========================================================================
    // 4. Risk Rail 2: Dead-Man Switch (Heartbeat TTL) & Cooldown
    // =========================================================================

    function test_09_RevertWhenHeartbeatExpiresAndRecoverOnHeartbeat() public {
        uint256 lastHb = vault.lastHeartbeat();
        vm.warp(lastHb + defaultPolicy.heartbeatTTL + 1);
        assertFalse(vault.isHeartbeatAlive());

        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(
                AegisTradingVault.HeartbeatExpired.selector, lastHb, defaultPolicy.heartbeatTTL, block.timestamp
            )
        );
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));

        // Stranger cannot ping heartbeat
        vm.prank(attacker);
        vm.expectRevert(AegisTradingVault.OnlyOwnerOrAgent.selector);
        vault.heartbeat();

        // Owner refreshes heartbeat -> agent unblocked
        vm.prank(owner);
        vault.heartbeat();
        assertTrue(vault.isHeartbeatAlive());

        vm.prank(agent);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));
        assertEq(vault.totalTradesExecuted(), 1);
    }

    function test_10_RevertWhenTradeCooldownActive() public {
        vm.prank(agent);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));

        uint256 nextAllowed = block.timestamp + defaultPolicy.minTradeInterval;
        vm.warp(block.timestamp + 30);

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AegisTradingVault.TradeCooldownActive.selector, nextAllowed));
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));

        vm.warp(nextAllowed);
        vm.prank(agent);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));
        assertEq(vault.totalTradesExecuted(), 2);
    }

    // =========================================================================
    // 5. Risk Rail 3: Token & Router Allowlist
    // =========================================================================

    function test_11_RevertOnUnallowlistedRouter() public {
        AegisTradingVault.GuardedSwapParams memory p = _swapParams(address(usdt), address(whsk), 100e6);
        p.router = attacker;

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AegisTradingVault.RouterNotAllowed.selector, attacker));
        vault.executeGuardedSwap(p);
    }

    function test_12_RevertOnUnallowlistedTokenOrSameToken() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AegisTradingVault.TokenNotAllowed.selector, address(scamToken)));
        vault.executeGuardedSwap(_swapParams(address(usdt), address(scamToken), 100e6));

        vm.prank(agent);
        vm.expectRevert(AegisTradingVault.SameTokenSwap.selector);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(usdt), 100e6));
    }

    // =========================================================================
    // 6. Risk Rail 4: Per-Trade Notional Cap
    // =========================================================================

    function test_13_RevertWhenSingleTradeExceedsNotionalCap() public {
        // Cap is $500; attempt $501 USDT -> WHSK
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AegisTradingVault.TradeCapExceeded.selector, 501e6, 500e6));
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 501e6));

        // Also works when selling WHSK -> USDT: deposit 10,000 WHSK ($1,000), try selling 6,000 WHSK ($600 > $500)
        vm.startPrank(owner);
        whsk.approve(address(vault), 10_000e18);
        vault.deposit(address(whsk), 10_000e18);
        vm.stopPrank();

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AegisTradingVault.TradeCapExceeded.selector, 600e6, 500e6));
        vault.executeGuardedSwap(_swapParams(address(whsk), address(usdt), 6_000e18));
    }

    // =========================================================================
    // 7. Risk Rail 5: Rolling 24-Hour Volume Ring Buffer
    // =========================================================================

    function test_14_Rolling24hVolumeCapEnforcedAndExpiresCleanly() public {
        // Max daily volume = $1,500; execute 3 x $500 trades across 3 hours
        for (uint256 i = 0; i < 3; i++) {
            vm.prank(agent);
            vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 500e6));
            vm.warp(block.timestamp + 3_600); // +1 hour
            vm.prank(agent);
            vault.heartbeat();
        }
        assertEq(vault.rollingVolume24h(), 1_500e6);
        assertEq(vault.remainingDailyVolume(), 0);

        // 4th trade within 24h MUST revert even for $1
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(AegisTradingVault.DailyVolumeCapExceeded.selector, 1_500e6, 1e6, 1_500e6)
        );
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 1e6));

        // Advance 21 more hours (total 24h since trade #1) -> trade #1 bucket expires, freeing $500!
        for (uint256 h = 0; h < 21; h++) {
            vm.warp(block.timestamp + 3_600);
            vm.prank(agent);
            vault.heartbeat();
        }
        assertEq(vault.rollingVolume24h(), 1_000e6);
        assertEq(vault.remainingDailyVolume(), 500e6);

        // Now a $500 trade succeeds!
        vm.prank(agent);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 500e6));
        assertEq(vault.rollingVolume24h(), 1_500e6);
    }

    function test_15_Rolling24hPreventsMidnightDoubleSpend() public {
        // Set time to 23:55 UTC on a day boundary
        uint256 midnight = ((block.timestamp / 86_400) + 1) * 86_400;
        vm.warp(midnight - 300);
        vm.prank(owner);
        vault.heartbeat();

        // Spend full $1,500 budget before midnight
        for (uint256 i = 0; i < 3; i++) {
            vm.prank(agent);
            vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 500e6));
            vm.warp(block.timestamp + 65);
        }

        // Cross midnight to 00:05 UTC (only 10 min later)
        vm.warp(midnight + 300);
        // Must STILL block — unlike naive day-id counters!
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(AegisTradingVault.DailyVolumeCapExceeded.selector, 1_500e6, 100e6, 1_500e6)
        );
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));
    }

    // =========================================================================
    // 8. Risk Rail 6: Slippage Rail & Balance-Delta Verification
    // =========================================================================

    function test_16_RevertOnExcessiveSlippageOrSandwichAttack() public {
        // Policy maxSlippageBps = 100 (1.00%). Simulate 2.50% sandwich attack (250 bps)
        router.setSimulatedSlippageBps(250);

        vm.prank(agent);
        vm.expectRevert(); // Router rejects amountOut < effectiveMinOut enforced by vault
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 400e6));
    }

    function test_17_RevertWhenMaliciousRouterShortDeliversTokens() public {
        // Adversarial router lies about returned amountOut and only transfers 50% of tokens!
        router.setSimulateShortDelivery(true);

        uint256 expectedRef = router.quoteExactInput(address(usdt), address(whsk), 500, 400e6);
        uint256 policyMin = (expectedRef * (10_000 - defaultPolicy.maxSlippageBps)) / 10_000;
        uint256 actualShort = ((expectedRef * (10_000 - 20)) / 10_000) / 2;

        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(AegisTradingVault.SlippageExceeded.selector, actualShort, policyMin, expectedRef)
        );
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 400e6));
    }

    function test_18_AgentCannotBypassPolicySlippageWithZeroMinOut() public {
        router.setSimulatedSlippageBps(150); // 1.50% > 1.00% policy cap
        AegisTradingVault.GuardedSwapParams memory p = _swapParams(address(usdt), address(whsk), 200e6);
        p.minAmountOut = 0; // Hallucinating agent passes 0 minAmountOut!

        // Vault MUST still enforce policyMinOut = 99% of quoter reference and revert!
        vm.prank(agent);
        vm.expectRevert();
        vault.executeGuardedSwap(p);
    }

    // =========================================================================
    // 9. Risk Rail 7: Drawdown Circuit Breaker
    // =========================================================================

    function test_19_DrawdownCircuitBreakerBlocksAgentAndLatches() public {
        // Deposit WHSK so vault holds $5,000 USDT + 50,000 WHSK ($5,000) = $10,000 extra => $20,000 total
        vm.startPrank(owner);
        whsk.approve(address(vault), 100_000e18);
        vault.deposit(address(whsk), 100_000e18); // +$10,000 => total NAV = $20,000, HWM = $20,000
        vm.stopPrank();

        // WHSK drops -12% ($0.10 -> $0.088): portfolio NAV drops $1,200 / $20,000 = 6.00% (600 bps > 500 bps cap!)
        router.setPriceE18(address(whsk), 0.088e18);
        assertEq(vault.currentDrawdownBps(), 600);

        // Even BEFORE anyone calls checkCircuitBreaker(), agent swap MUST revert!
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(
                AegisTradingVault.DrawdownLimitBreached.selector, 18_800e6, 20_000e6, 600, 500
            )
        );
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));

        // Permissionless keeper/sentinel latches circuit breaker permanently
        vm.prank(attacker);
        bool tripped = vault.checkCircuitBreaker();
        assertTrue(tripped);
        assertTrue(vault.circuitBreakerTripped());

        // Even if price rebounds back to $0.10, breaker stays latched until owner reviews!
        router.setPriceE18(address(whsk), 0.10e18);
        vm.prank(agent);
        vm.expectRevert(AegisTradingVault.CircuitBreakerTripped.selector);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));

        // Only owner can reset circuit breaker
        vm.prank(agent);
        vm.expectRevert(AegisTradingVault.OnlyOwner.selector);
        vault.resetCircuitBreaker();

        vm.prank(owner);
        vault.resetCircuitBreaker();
        assertFalse(vault.circuitBreakerTripped());

        // Agent resumes safely
        vm.prank(agent);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));
        assertEq(vault.totalTradesExecuted(), 1);
    }

    function test_20_PostTradeDrawdownBreachRevertsTradeAtomically() public {
        // Set very tight drawdown (50 bps = 0.50%) and higher slippage tolerance (1500 bps) with 12% mock spread
        AegisTradingVault.RiskPolicy memory tight = AegisTradingVault.RiskPolicy({
            maxTradeNotional: 1_000e6,
            maxDailyVolume: 5_000e6,
            maxDrawdownBps: 50,
            maxSlippageBps: 1_500,
            heartbeatTTL: 21_600,
            minTradeInterval: 0
        });
        vm.prank(owner);
        vault.setPolicy(tight);
        router.setSimulatedSlippageBps(1_000); // 10% loss on a $1,000 trade = $100 loss on $10,000 = 1.00% DD > 0.50%

        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(
                AegisTradingVault.DrawdownLimitBreached.selector, 9_900e6, 10_000e6, 100, 50
            )
        );
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 1_000e6));

        // Vault balances completely unchanged!
        assertEq(usdt.balanceOf(address(vault)), 10_000e6);
    }

    // =========================================================================
    // 10. Security: Reentrancy, Policy Bounds, Deadline, Rotation
    // =========================================================================

    function test_21_ReentrancyAttackBlocked() public {
        // Worst-case scenario: smart-contract agent is ALSO an allowlisted router attempting reentrant double-spend
        ReentrantRouter evil = new ReentrantRouter(vault, address(usdt), address(whsk));
        vm.startPrank(owner);
        vault.setRouterAllowed(address(evil), true);
        vault.setAgent(address(evil));
        vm.stopPrank();

        AegisTradingVault.GuardedSwapParams memory p = _swapParams(address(usdt), address(whsk), 100e6);
        p.router = address(evil);

        vm.prank(address(evil));
        vm.expectRevert(AegisTradingVault.Reentrancy.selector);
        vault.executeGuardedSwap(p);
    }

    function test_22_InvalidPolicyRejected() public {
        AegisTradingVault.RiskPolicy memory bad = defaultPolicy;
        bad.maxDrawdownBps = 6_000; // > 50% hard cap
        vm.prank(owner);
        vm.expectRevert(AegisTradingVault.InvalidPolicy.selector);
        vault.setPolicy(bad);

        bad = defaultPolicy;
        bad.maxDailyVolume = 100e6; // < maxTradeNotional
        vm.prank(owner);
        vm.expectRevert(AegisTradingVault.InvalidPolicy.selector);
        vault.setPolicy(bad);

        bad = defaultPolicy;
        bad.heartbeatTTL = 30; // < 60s minimum
        vm.prank(owner);
        vm.expectRevert(AegisTradingVault.InvalidPolicy.selector);
        vault.setPolicy(bad);
    }

    function test_23_ExpiredDeadlineAndInsufficientBalanceRevert() public {
        AegisTradingVault.GuardedSwapParams memory p = _swapParams(address(usdt), address(whsk), 100e6);
        p.deadline = block.timestamp - 1;
        vm.prank(agent);
        vm.expectRevert(AegisTradingVault.DeadlineExpired.selector);
        vault.executeGuardedSwap(p);

        // Vault holds 0 WHSK right now
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(AegisTradingVault.InsufficientVaultBalance.selector, 0, 100e18)
        );
        vault.executeGuardedSwap(_swapParams(address(whsk), address(usdt), 100e18));
    }

    function test_24_AgentRotationAndOwnershipTransfer() public {
        address newAgent = address(0xCAFE);
        vm.prank(owner);
        vault.setAgent(newAgent);

        // Old agent immediately revoked
        vm.prank(agent);
        vm.expectRevert(AegisTradingVault.OnlyAgent.selector);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));

        // New agent authorized
        vm.prank(newAgent);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));
        assertEq(vault.totalTradesExecuted(), 1);

        // Owner can transfer ownership safely
        vm.prank(owner);
        vault.transferOwnership(address(0xD00D));
        assertEq(vault.owner(), address(0xD00D));
    }

    function test_30_DirectTransferSyncHighWaterMarkAndUnremoveableQuoteAsset() public {
        // Direct transfer of USDT + syncHighWaterMark updates HWM upward cleanly
        usdt.mint(address(vault), 2_500e6);
        assertEq(vault.totalNav(), 12_500e6);
        vm.prank(owner);
        vault.syncHighWaterMark();
        assertEq(vault.highWaterMarkNav(), 12_500e6);

        // Quote asset cannot be removed from allowlist
        vm.prank(owner);
        vm.expectRevert(AegisTradingVault.InvalidPolicy.selector);
        vault.setTokenAllowed(address(usdt), false);
    }

    // =========================================================================
    // 11. HskSwapV3TwapQuoter Accuracy (Real Mainnet Pool Slot0 & TWAP)
    // =========================================================================

    function test_25_HskSwapV3TwapQuoterMatchesRealMainnetPoolPrice() public {
        // Exact live HashKey Chain Mainnet WHSK/USDT pool parameters queried on block 30829819:
        // sqrtPriceX96 = 25055738251564958613595, tick = -299350 (~$0.1000 / WHSK)
        MockV3Pool pool = new MockV3Pool(address(whsk), address(usdt), 500, 25055738251564958613595, -299350);
        HskSwapV3TwapQuoter v3Quoter = new HskSwapV3TwapQuoter(address(usdt), 300);
        v3Quoter.setPool(address(whsk), address(pool));

        // Spot fallback (cardinality == 1): 100 WHSK -> ~$10.00 USDT (10_000_000)
        uint256 usdtQuote = v3Quoter.quoteExactInput(address(whsk), address(usdt), 500, 100e18);
        assertApproxEqRel(usdtQuote, 10_001_200, 0.001e18); // within 0.1%

        // Reverse direction: 10 USDT -> ~100 WHSK
        uint256 whskQuote = v3Quoter.quoteExactInput(address(usdt), address(whsk), 500, 10e6);
        assertApproxEqRel(whskQuote, 99.988e18, 0.001e18);

        // Enable multi-slot TWAP observation (cardinality == 10, twapTick = -299350)
        pool.setTwap(10, -299350);
        uint256 twapVal = v3Quoter.valueInQuote(address(whsk), 1_000e18);
        assertApproxEqRel(twapVal, 100e6, 0.002e18);
    }

    // =========================================================================
    // 12. Fuzz Tests (1,000 runs each — Solvency & Risk Rail Invariants)
    // =========================================================================

    function testFuzz_26_PerTradeCapNeverBypassed(uint256 amountIn) public {
        amountIn = bound(amountIn, 1e6, 10_000e6);

        vm.prank(agent);
        if (amountIn > defaultPolicy.maxTradeNotional) {
            vm.expectRevert(
                abi.encodeWithSelector(
                    AegisTradingVault.TradeCapExceeded.selector, amountIn, defaultPolicy.maxTradeNotional
                )
            );
            vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), amountIn));
        } else {
            uint256 out = vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), amountIn));
            assertGt(out, 0);
            assertLe(vault.rollingVolume24h(), defaultPolicy.maxDailyVolume);
            assertEq(usdt.allowance(address(vault), address(router)), 0);
        }
    }

    function testFuzz_27_SlippageRailNeverBypassed(uint16 simSlippageBps, uint256 amountIn) public {
        simSlippageBps = uint16(bound(simSlippageBps, 0, 2_500));
        amountIn = bound(amountIn, 10e6, 500e6);

        router.setSimulatedSlippageBps(simSlippageBps);

        vm.prank(agent);
        if (simSlippageBps > defaultPolicy.maxSlippageBps) {
            vm.expectRevert();
            vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), amountIn));
            // Vault capital strictly intact on revert
            assertEq(usdt.balanceOf(address(vault)), 10_000e6);
        } else {
            uint256 out = vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), amountIn));
            uint256 ref = router.quoteExactInput(address(usdt), address(whsk), 500, amountIn);
            uint256 minAllowed = (ref * (10_000 - defaultPolicy.maxSlippageBps)) / 10_000;
            assertGe(out, minAllowed);
        }
    }

    function testFuzz_28_SolvencyAndOwnerWithdrawInvariant(uint256 trade1, uint256 trade2, uint256 withdrawAmt) public {
        trade1 = bound(trade1, 10e6, 500e6);
        trade2 = bound(trade2, 10e6, 500e6);

        vm.prank(agent);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), trade1));

        vm.warp(block.timestamp + 61);
        vm.prank(agent);
        vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), trade2));

        // NAV never drops more than maxSlippageBps on traded notional
        uint256 totalTraded = trade1 + trade2;
        uint256 maxExpectedSlippageCost = (totalTraded * defaultPolicy.maxSlippageBps) / 10_000 + 2;
        assertGe(vault.totalNav() + maxExpectedSlippageCost, 10_000e6);

        // Owner can always withdraw any remaining USDT cleanly
        uint256 remUsdt = usdt.balanceOf(address(vault));
        withdrawAmt = bound(withdrawAmt, 1, remUsdt);
        uint256 ownerBefore = usdt.balanceOf(owner);
        vm.prank(owner);
        vault.withdraw(address(usdt), withdrawAmt, owner);
        assertEq(usdt.balanceOf(owner) - ownerBefore, withdrawAmt);
    }

    function testFuzz_29_DrawdownBreakerInvariant(uint256 newPriceE18) public {
        // Seed 50/50 portfolio: $10,000 USDT + 100,000 WHSK ($10,000) = $20,000
        vm.startPrank(owner);
        whsk.approve(address(vault), 100_000e18);
        vault.deposit(address(whsk), 100_000e18);
        vm.stopPrank();

        newPriceE18 = bound(newPriceE18, 0.01e18, 0.25e18);
        router.setPriceE18(address(whsk), newPriceE18);

        uint256 dd = vault.currentDrawdownBps();
        bool tripped = vault.checkCircuitBreaker();

        if (dd >= defaultPolicy.maxDrawdownBps) {
            assertTrue(tripped);
            vm.prank(agent);
            vm.expectRevert(AegisTradingVault.CircuitBreakerTripped.selector);
            vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));
        } else {
            assertFalse(tripped);
            vm.prank(agent);
            uint256 out = vault.executeGuardedSwap(_swapParams(address(usdt), address(whsk), 100e6));
            assertGt(out, 0);
        }
    }
}
