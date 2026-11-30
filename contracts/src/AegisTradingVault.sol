// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20Minimal, SafeTransferLib} from "./interfaces/IERC20Minimal.sol";
import {IAegisPriceQuoter, IHskSwapRouter} from "./interfaces/IHskSwapRouter.sol";

/// @title AegisTradingVault
/// @notice Non-custodial AI agent trading vault with atomic EVM risk rails on HashKey Chain.
/// @dev Custody stays strictly with `owner`. The hot `agent` signer can ONLY invoke `executeGuardedSwap`
///      subject to 7 atomic on-chain invariants:
///      1) Emergency pause kill-switch
///      2) Dead-man switch (heartbeat TTL expiry)
///      3) Strict token & router allowlists (zero arbitrary call targets)
///      4) Per-trade notional cap (denominated in `quoteAsset`)
///      5) True rolling 24-hour volume cap (24-slot hourly ring buffer, immune to midnight resets)
///      6) On-chain reference quoter slippage rail + forced `recipient == address(this)` + actual balance-delta check
///      7) High-water-mark maximum drawdown circuit breaker (auto-locks agent when portfolio NAV breaches threshold)
contract AegisTradingVault {
    using SafeTransferLib for address;

    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant MAX_CONFIGURABLE_DRAWDOWN_BPS = 5_000; // 50% hard safety ceiling
    uint256 public constant MAX_CONFIGURABLE_SLIPPAGE_BPS = 2_000; // 20% hard safety ceiling
    uint256 private constant HOURS_PER_DAY = 24;
    uint40 private constant HOUR_OFFSET = 24; // Prevents uninitialized 0-bucket collision at small timestamps

    struct RiskPolicy {
        uint256 maxTradeNotional; // Max single swap notional in quoteAsset units
        uint256 maxDailyVolume;   // Max rolling 24h swap notional in quoteAsset units
        uint16 maxDrawdownBps;    // Hard max drawdown from highWaterMarkNav (e.g. 500 = 5.00%)
        uint16 maxSlippageBps;    // Max slippage vs on-chain quoter (e.g. 100 = 1.00%)
        uint32 heartbeatTTL;      // Dead-man switch timeout in seconds (e.g. 21600 = 6h)
        uint32 minTradeInterval;  // Optional minimum cooldown seconds between trades
    }

    struct GuardedSwapParams {
        address router;
        address tokenIn;
        address tokenOut;
        uint24 fee;
        uint256 amountIn;
        uint256 minAmountOut;
        uint256 deadline;
        bytes32 signalHash;       // keccak256 of off-chain AI signal & reasoning trace for auditability
    }

    struct VolumeBucket {
        uint40 hourId;
        uint216 notional;
    }

    address public owner;
    address public agent;
    address public immutable quoteAsset;
    IAegisPriceQuoter public quoter;

    RiskPolicy public policy;

    bool public paused;
    bool public circuitBreakerTripped;
    uint256 public highWaterMarkNav;
    uint256 public lastHeartbeat;
    uint256 public lastTradeAt;
    uint256 public totalTradesExecuted;

    mapping(address => bool) public allowedTokens;
    mapping(address => bool) public allowedRouters;

    address[] private _trackedTokens;
    mapping(address => bool) private _isTracked;

    VolumeBucket[24] private _volumeBuckets;
    uint256 private _reentrancyLock = 1;

    // --- Custom Errors ---
    error OnlyOwner();
    error OnlyAgent();
    error OnlyOwnerOrAgent();
    error ZeroAddress();
    error ZeroAmount();
    error Reentrancy();
    error InvalidPolicy();
    error VaultPaused();
    error CircuitBreakerTripped();
    error HeartbeatExpired(uint256 lastHeartbeat, uint256 ttl, uint256 currentTime);
    error TradeCooldownActive(uint256 nextAllowedAt);
    error RouterNotAllowed(address router);
    error TokenNotAllowed(address token);
    error SameTokenSwap();
    error DeadlineExpired();
    error InsufficientVaultBalance(uint256 available, uint256 required);
    error TradeCapExceeded(uint256 notional, uint256 maxTradeNotional);
    error DailyVolumeCapExceeded(uint256 current24hVolume, uint256 tradeNotional, uint256 maxDailyVolume);
    error InvalidReferenceQuote();
    error SlippageExceeded(uint256 actualOut, uint256 effectiveMinOut, uint256 referenceOut);
    error DrawdownLimitBreached(uint256 currentNav, uint256 highWaterMark, uint256 drawdownBps, uint256 maxDrawdownBps);

    // --- Events ---
    event Deposited(address indexed token, address indexed from, uint256 amount, uint256 newNav, uint256 newHighWaterMark);
    event Withdrawn(address indexed token, address indexed to, uint256 amount, uint256 newNav, uint256 newHighWaterMark);
    event AgentUpdated(address indexed oldAgent, address indexed newAgent);
    event OwnerTransferred(address indexed oldOwner, address indexed newOwner);
    event QuoterUpdated(address indexed oldQuoter, address indexed newQuoter);
    event PolicyUpdated(
        uint256 maxTradeNotional,
        uint256 maxDailyVolume,
        uint16 maxDrawdownBps,
        uint16 maxSlippageBps,
        uint32 heartbeatTTL,
        uint32 minTradeInterval
    );
    event TokenAllowlistUpdated(address indexed token, bool allowed);
    event RouterAllowlistUpdated(address indexed router, bool allowed);
    event HeartbeatRecorded(address indexed caller, uint256 timestamp, uint256 expiresAt);
    event PausedStateChanged(bool paused);
    event CircuitBreakerTrippedEvent(uint256 currentNav, uint256 highWaterMark, uint256 drawdownBps);
    event CircuitBreakerReset(uint256 newHighWaterMark);
    event GuardedSwapExecuted(
        address indexed router,
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 tradeNotional,
        uint256 navAfter,
        uint256 rollingVol24h,
        bytes32 signalHash
    );

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    modifier onlyAgent() {
        if (msg.sender != agent) revert OnlyAgent();
        _;
    }

    modifier onlyOwnerOrAgent() {
        if (msg.sender != owner && msg.sender != agent) revert OnlyOwnerOrAgent();
        _;
    }

    modifier nonReentrant() {
        if (_reentrancyLock == 2) revert Reentrancy();
        _reentrancyLock = 2;
        _;
        _reentrancyLock = 1;
    }

    constructor(
        address _owner,
        address _agent,
        address _quoteAsset,
        address _quoter,
        RiskPolicy memory _policy
    ) {
        if (_owner == address(0) || _agent == address(0) || _quoteAsset == address(0) || _quoter == address(0)) {
            revert ZeroAddress();
        }
        _validatePolicy(_policy);

        owner = _owner;
        agent = _agent;
        quoteAsset = _quoteAsset;
        quoter = IAegisPriceQuoter(_quoter);
        policy = _policy;
        lastHeartbeat = block.timestamp;

        // Quote asset is always allowlisted and tracked for NAV accounting.
        allowedTokens[_quoteAsset] = true;
        _trackToken(_quoteAsset);

        emit TokenAllowlistUpdated(_quoteAsset, true);
        emit PolicyUpdated(
            _policy.maxTradeNotional,
            _policy.maxDailyVolume,
            _policy.maxDrawdownBps,
            _policy.maxSlippageBps,
            _policy.heartbeatTTL,
            _policy.minTradeInterval
        );
    }

    // =========================================================================
    // Owner Custody & Governance (Always Non-Custodial)
    // =========================================================================

    /// @notice Deposit allowlisted ERC-20 capital into the vault and update high-water mark cleanly.
    function deposit(address token, uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (!allowedTokens[token]) revert TokenNotAllowed(token);

        uint256 navBefore = totalNav();
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 navAfter = totalNav();

        uint256 delta = navAfter > navBefore ? navAfter - navBefore : 0;
        if (highWaterMarkNav == 0) {
            highWaterMarkNav = navAfter;
        } else {
            highWaterMarkNav += delta;
            if (navAfter > highWaterMarkNav) highWaterMarkNav = navAfter;
        }

        lastHeartbeat = block.timestamp;
        emit Deposited(token, msg.sender, amount, navAfter, highWaterMarkNav);
    }

    /// @notice Owner-only withdrawal. ALWAYS available even if paused, circuit-broken, or heartbeat expired.
    function withdraw(address token, uint256 amount, address to) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();

        uint256 navBefore = totalNav();
        token.safeTransfer(to, amount);
        uint256 navAfter = totalNav();

        if (navAfter == 0) {
            highWaterMarkNav = 0;
        } else if (navBefore > 0 && highWaterMarkNav > 0) {
            // Preserve exact drawdown percentage across capital withdrawals.
            highWaterMarkNav = (highWaterMarkNav * navAfter) / navBefore;
            if (highWaterMarkNav < navAfter) highWaterMarkNav = navAfter;
        } else {
            highWaterMarkNav = navAfter;
        }

        emit Withdrawn(token, to, amount, navAfter, highWaterMarkNav);
    }

    /// @notice Withdraws 100% of every tracked token balance to `to` in one emergency transaction.
    function emergencyWithdrawAll(address to) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 len = _trackedTokens.length;
        for (uint256 i = 0; i < len; i++) {
            address token = _trackedTokens[i];
            uint256 bal = IERC20Minimal(token).balanceOf(address(this));
            if (bal > 0) {
                token.safeTransfer(to, bal);
                emit Withdrawn(token, to, bal, 0, 0);
            }
        }
        highWaterMarkNav = 0;
    }

    function setPolicy(RiskPolicy calldata newPolicy) external onlyOwner {
        _validatePolicy(newPolicy);
        policy = newPolicy;
        lastHeartbeat = block.timestamp;
        emit PolicyUpdated(
            newPolicy.maxTradeNotional,
            newPolicy.maxDailyVolume,
            newPolicy.maxDrawdownBps,
            newPolicy.maxSlippageBps,
            newPolicy.heartbeatTTL,
            newPolicy.minTradeInterval
        );
    }

    function setTokenAllowed(address token, bool allowed) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        if (token == quoteAsset && !allowed) revert InvalidPolicy();
        allowedTokens[token] = allowed;
        if (allowed) _trackToken(token);
        emit TokenAllowlistUpdated(token, allowed);
    }

    function setRouterAllowed(address router, bool allowed) external onlyOwner {
        if (router == address(0)) revert ZeroAddress();
        allowedRouters[router] = allowed;
        emit RouterAllowlistUpdated(router, allowed);
    }

    function setAgent(address newAgent) external onlyOwner {
        if (newAgent == address(0)) revert ZeroAddress();
        address old = agent;
        agent = newAgent;
        emit AgentUpdated(old, newAgent);
    }

    function setQuoter(address newQuoter) external onlyOwner {
        if (newQuoter == address(0)) revert ZeroAddress();
        address old = address(quoter);
        quoter = IAegisPriceQuoter(newQuoter);
        emit QuoterUpdated(old, newQuoter);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        address old = owner;
        owner = newOwner;
        emit OwnerTransferred(old, newOwner);
    }

    /// @notice Instant emergency kill-switch freezing all AI agent execution.
    function pause() external onlyOwner {
        paused = true;
        emit PausedStateChanged(true);
    }

    function unpause() external onlyOwner {
        paused = false;
        lastHeartbeat = block.timestamp;
        emit PausedStateChanged(false);
    }

    /// @notice Resets a tripped drawdown circuit breaker and re-baselines HWM to live NAV.
    function resetCircuitBreaker() external onlyOwner {
        circuitBreakerTripped = false;
        highWaterMarkNav = totalNav();
        lastHeartbeat = block.timestamp;
        emit CircuitBreakerReset(highWaterMarkNav);
    }

    /// @notice Syncs high-water mark upward if tokens were transferred directly into the vault.
    function syncHighWaterMark() external onlyOwner {
        uint256 nav = totalNav();
        if (nav > highWaterMarkNav) highWaterMarkNav = nav;
    }

    // =========================================================================
    // Dead-Man Switch & Permissionless Circuit Breaker Monitor
    // =========================================================================

    /// @notice Extends the dead-man switch window. Callable by owner or agent.
    function heartbeat() external onlyOwnerOrAgent {
        lastHeartbeat = block.timestamp;
        emit HeartbeatRecorded(msg.sender, block.timestamp, block.timestamp + policy.heartbeatTTL);
    }

    /// @notice Permissionless risk sentinel: permanently latches circuit breaker if live drawdown breaches maxDrawdownBps.
    function checkCircuitBreaker() external returns (bool tripped) {
        if (circuitBreakerTripped) return true;
        uint256 nav = totalNav();
        uint256 dd = _drawdownBps(nav, highWaterMarkNav);
        if (dd >= policy.maxDrawdownBps) {
            circuitBreakerTripped = true;
            emit CircuitBreakerTrippedEvent(nav, highWaterMarkNav, dd);
            return true;
        }
        return false;
    }

    // =========================================================================
    // AI Agent Guarded Execution (All 7 Risk Rails Enforced Atomically)
    // =========================================================================

    function executeGuardedSwap(GuardedSwapParams calldata params)
        external
        onlyAgent
        nonReentrant
        returns (uint256 actualOut)
    {
        RiskPolicy memory p = policy;
        uint256 tradeNotional = _preflightSwap(params, p);

        // Rail 6: On-chain reference quote, forced recipient = address(this) & exact balance-delta verification
        actualOut = _executeRouterSwap(params, p.maxSlippageBps);

        // Record rolling 24h volume & trade telemetry
        uint256 newVol24h = _recordVolume(tradeNotional);
        lastTradeAt = block.timestamp;
        totalTradesExecuted += 1;

        // Rail 7 (Post-trade): Verify swap execution itself did not breach max drawdown
        uint256 navAfter = _enforceDrawdownRail(p.maxDrawdownBps);

        emit GuardedSwapExecuted(
            params.router,
            params.tokenIn,
            params.tokenOut,
            params.amountIn,
            actualOut,
            tradeNotional,
            navAfter,
            newVol24h,
            params.signalHash
        );
    }

    function _preflightSwap(GuardedSwapParams calldata params, RiskPolicy memory p)
        internal
        returns (uint256 tradeNotional)
    {
        // Rail 1 & 2: Pause kill-switch, circuit breaker, dead-man switch & cooldown
        if (paused) revert VaultPaused();
        if (circuitBreakerTripped) revert CircuitBreakerTripped();
        if (block.timestamp > lastHeartbeat + p.heartbeatTTL) {
            revert HeartbeatExpired(lastHeartbeat, p.heartbeatTTL, block.timestamp);
        }
        if (p.minTradeInterval > 0 && lastTradeAt > 0 && block.timestamp < lastTradeAt + p.minTradeInterval) {
            revert TradeCooldownActive(lastTradeAt + p.minTradeInterval);
        }

        // Rail 3: Strict router & token allowlists + basic hygiene
        if (!allowedRouters[params.router]) revert RouterNotAllowed(params.router);
        if (!allowedTokens[params.tokenIn]) revert TokenNotAllowed(params.tokenIn);
        if (!allowedTokens[params.tokenOut]) revert TokenNotAllowed(params.tokenOut);
        if (params.tokenIn == params.tokenOut) revert SameTokenSwap();
        if (params.amountIn == 0) revert ZeroAmount();
        if (params.deadline < block.timestamp) revert DeadlineExpired();

        uint256 availableIn = IERC20Minimal(params.tokenIn).balanceOf(address(this));
        if (availableIn < params.amountIn) revert InsufficientVaultBalance(availableIn, params.amountIn);

        // Rail 7 (Pre-trade): Enforce live portfolio drawdown against high-water mark
        _enforceDrawdownRail(p.maxDrawdownBps);

        // Rail 4 & 5: Per-trade notional cap + true rolling 24-hour volume cap
        tradeNotional = _valueInQuote(params.tokenIn, params.amountIn);
        if (tradeNotional == 0) revert InvalidReferenceQuote();
        if (tradeNotional > p.maxTradeNotional) {
            revert TradeCapExceeded(tradeNotional, p.maxTradeNotional);
        }
        uint256 vol24h = rollingVolume24h();
        if (vol24h + tradeNotional > p.maxDailyVolume) {
            revert DailyVolumeCapExceeded(vol24h, tradeNotional, p.maxDailyVolume);
        }
    }

    function _enforceDrawdownRail(uint16 maxDrawdownBps) internal returns (uint256 nav) {
        nav = totalNav();
        if (nav > highWaterMarkNav) highWaterMarkNav = nav;
        uint256 dd = _drawdownBps(nav, highWaterMarkNav);
        if (dd >= maxDrawdownBps) {
            revert DrawdownLimitBreached(nav, highWaterMarkNav, dd, maxDrawdownBps);
        }
    }

    function _executeRouterSwap(GuardedSwapParams calldata params, uint16 maxSlippageBps)
        internal
        returns (uint256 actualOut)
    {
        uint256 expectedOut = quoter.quoteExactInput(params.tokenIn, params.tokenOut, params.fee, params.amountIn);
        if (expectedOut == 0) revert InvalidReferenceQuote();

        uint256 policyMinOut = (expectedOut * (BPS_DENOMINATOR - maxSlippageBps)) / BPS_DENOMINATOR;
        uint256 effectiveMinOut = params.minAmountOut > policyMinOut ? params.minAmountOut : policyMinOut;
        if (effectiveMinOut == 0) revert InvalidReferenceQuote();

        uint256 outBalBefore = IERC20Minimal(params.tokenOut).balanceOf(address(this));

        params.tokenIn.safeApprove(params.router, 0);
        params.tokenIn.safeApprove(params.router, params.amountIn);

        IHskSwapRouter(params.router).exactInputSingle(
            IHskSwapRouter.ExactInputSingleParams({
                tokenIn: params.tokenIn,
                tokenOut: params.tokenOut,
                fee: params.fee,
                recipient: address(this),
                deadline: params.deadline,
                amountIn: params.amountIn,
                amountOutMinimum: effectiveMinOut,
                sqrtPriceLimitX96: 0
            })
        );

        // Immediately clear residual router allowance
        params.tokenIn.safeApprove(params.router, 0);

        uint256 outBalAfter = IERC20Minimal(params.tokenOut).balanceOf(address(this));
        actualOut = outBalAfter > outBalBefore ? outBalAfter - outBalBefore : 0;
        if (actualOut < effectiveMinOut) {
            revert SlippageExceeded(actualOut, effectiveMinOut, expectedOut);
        }
    }

    // =========================================================================
    // View Functions (Dashboard & Agent Pre-Flight Telemetry)
    // =========================================================================

    function totalNav() public view returns (uint256 nav) {
        uint256 len = _trackedTokens.length;
        for (uint256 i = 0; i < len; i++) {
            address token = _trackedTokens[i];
            uint256 bal = IERC20Minimal(token).balanceOf(address(this));
            if (bal > 0) {
                nav += _valueInQuote(token, bal);
            }
        }
    }

    function currentDrawdownBps() external view returns (uint256) {
        return _drawdownBps(totalNav(), highWaterMarkNav);
    }

    function isHeartbeatAlive() external view returns (bool) {
        return block.timestamp <= lastHeartbeat + policy.heartbeatTTL;
    }

    function rollingVolume24h() public view returns (uint256 total) {
        uint40 currentHour = _currentHourId();
        for (uint256 i = 0; i < HOURS_PER_DAY; i++) {
            VolumeBucket memory b = _volumeBuckets[i];
            if (b.hourId > 0 && currentHour < b.hourId + HOURS_PER_DAY) {
                total += uint256(b.notional);
            }
        }
    }

    function remainingDailyVolume() external view returns (uint256) {
        uint256 used = rollingVolume24h();
        return used >= policy.maxDailyVolume ? 0 : policy.maxDailyVolume - used;
    }

    function getTrackedTokens() external view returns (address[] memory) {
        return _trackedTokens;
    }

    /// @notice Full vault health snapshot in 1 RPC call for the dashboard & AI agent.
    function getVaultSnapshot()
        external
        view
        returns (
            uint256 nav,
            uint256 hwm,
            uint256 drawdownBps,
            uint256 vol24h,
            uint256 heartbeatExpiresAt,
            bool isPaused,
            bool isBreakerTripped,
            uint256 tradesCount
        )
    {
        nav = totalNav();
        hwm = highWaterMarkNav;
        drawdownBps = _drawdownBps(nav, hwm);
        vol24h = rollingVolume24h();
        heartbeatExpiresAt = lastHeartbeat + policy.heartbeatTTL;
        isPaused = paused;
        isBreakerTripped = circuitBreakerTripped;
        tradesCount = totalTradesExecuted;
    }

    // =========================================================================
    // Internal Helpers
    // =========================================================================

    function _valueInQuote(address token, uint256 amount) internal view returns (uint256) {
        if (amount == 0) return 0;
        if (token == quoteAsset) return amount;
        return quoter.valueInQuote(token, amount);
    }

    function _drawdownBps(uint256 nav, uint256 hwm) internal pure returns (uint256) {
        if (hwm == 0 || nav >= hwm) return 0;
        return ((hwm - nav) * BPS_DENOMINATOR) / hwm;
    }

    function _currentHourId() internal view returns (uint40) {
        return uint40(block.timestamp / 3600) + HOUR_OFFSET;
    }

    function _recordVolume(uint256 notional) internal returns (uint256 newVol24h) {
        uint40 currentHour = _currentHourId();
        uint256 slot = uint256(currentHour) % HOURS_PER_DAY;
        VolumeBucket storage b = _volumeBuckets[slot];

        if (b.hourId == currentHour) {
            b.notional = uint216(uint256(b.notional) + notional);
        } else {
            b.hourId = currentHour;
            b.notional = uint216(notional);
        }
        return rollingVolume24h();
    }

    function _trackToken(address token) internal {
        if (!_isTracked[token]) {
            _isTracked[token] = true;
            _trackedTokens.push(token);
        }
    }

    function _validatePolicy(RiskPolicy memory p) internal pure {
        if (
            p.maxTradeNotional == 0 || p.maxDailyVolume < p.maxTradeNotional || p.maxDrawdownBps == 0
                || p.maxDrawdownBps > MAX_CONFIGURABLE_DRAWDOWN_BPS || p.maxSlippageBps == 0
                || p.maxSlippageBps > MAX_CONFIGURABLE_SLIPPAGE_BPS || p.heartbeatTTL < 60
        ) {
            revert InvalidPolicy();
        }
    }
}
