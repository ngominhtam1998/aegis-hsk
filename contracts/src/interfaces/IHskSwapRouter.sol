// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice HSKSwap V3 SwapRouter interface verified on HashKey Chain Mainnet (0x1f3858C46F8F6fE76260b8208995D228C5cddc64).
/// @dev Matches exact selector 0x414bf389 (Uniswap V3 SwapRouter exactInputSingle with deadline).
interface IHskSwapRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/// @notice Minimal HSKSwap V3 / Uniswap V3 Pool interface for on-chain TWAP & spot reference quoting.
interface IHskSwapV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
    function slot0()
        external
        view
        returns (
            uint160 sqrtPriceX96,
            int24 tick,
            uint16 observationIndex,
            uint16 observationCardinality,
            uint16 observationCardinalityNext,
            uint8 feeProtocol,
            bool unlocked
        );
    function observe(uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s);
}

/// @notice Reference price quoter used by AegisTradingVault to enforce slippage bounds & compute portfolio NAV.
interface IAegisPriceQuoter {
    /// @notice Expected reference output amount of `tokenOut` for `amountIn` of `tokenIn` before slippage tolerance.
    function quoteExactInput(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn)
        external
        view
        returns (uint256 amountOut);

    /// @notice Converts `amount` of `token` into normalized `quoteAsset` (e.g. USDT 6-dec) value.
    function valueInQuote(address token, uint256 amount) external view returns (uint256 quoteValue);
}
