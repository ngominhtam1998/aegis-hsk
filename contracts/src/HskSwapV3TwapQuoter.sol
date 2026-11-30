// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IAegisPriceQuoter, IHskSwapV3Pool} from "./interfaces/IHskSwapRouter.sol";

/// @title HskSwapV3TwapQuoter
/// @notice Manipulation-resistant reference quoter reading live HSKSwap V3 pools on HashKey Chain.
/// @dev Uses V3 TWAP `observe()` when pool observation cardinality supports it, falling back to `slot0()` spot tick.
contract HskSwapV3TwapQuoter is IAegisPriceQuoter {
    address public owner;
    address public immutable quoteAsset;
    uint32 public twapWindow;

    /// @notice Maps baseToken => HSKSwap V3 pool paired with `quoteAsset`.
    mapping(address => address) public quotePools;

    error OnlyOwner();
    error InvalidPool();
    error UnsupportedPair(address tokenA, address tokenB);

    event PoolRegistered(address indexed baseToken, address indexed pool);
    event TwapWindowUpdated(uint32 twapWindow);

    constructor(address _quoteAsset, uint32 _twapWindow) {
        owner = msg.sender;
        quoteAsset = _quoteAsset;
        twapWindow = _twapWindow;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    function setPool(address baseToken, address pool) external onlyOwner {
        if (pool == address(0) || baseToken == address(0) || baseToken == quoteAsset) revert InvalidPool();
        address t0 = IHskSwapV3Pool(pool).token0();
        address t1 = IHskSwapV3Pool(pool).token1();
        bool valid = (t0 == baseToken && t1 == quoteAsset) || (t0 == quoteAsset && t1 == baseToken);
        if (!valid) revert InvalidPool();
        quotePools[baseToken] = pool;
        emit PoolRegistered(baseToken, pool);
    }

    function setTwapWindow(uint32 _twapWindow) external onlyOwner {
        twapWindow = _twapWindow;
        emit TwapWindowUpdated(_twapWindow);
    }

    /// @inheritdoc IAegisPriceQuoter
    function valueInQuote(address token, uint256 amount) public view override returns (uint256) {
        if (amount == 0) return 0;
        if (token == quoteAsset) return amount;
        address pool = quotePools[token];
        if (pool == address(0)) revert UnsupportedPair(token, quoteAsset);
        return _quotePool(pool, token, quoteAsset, amount);
    }

    /// @inheritdoc IAegisPriceQuoter
    function quoteExactInput(address tokenIn, address tokenOut, uint24, uint256 amountIn)
        external
        view
        override
        returns (uint256)
    {
        if (amountIn == 0) return 0;
        if (tokenIn == tokenOut) return amountIn;

        if (tokenOut == quoteAsset) {
            address pool = quotePools[tokenIn];
            if (pool == address(0)) revert UnsupportedPair(tokenIn, tokenOut);
            return _quotePool(pool, tokenIn, tokenOut, amountIn);
        }
        if (tokenIn == quoteAsset) {
            address pool = quotePools[tokenOut];
            if (pool == address(0)) revert UnsupportedPair(tokenIn, tokenOut);
            return _quotePool(pool, tokenIn, tokenOut, amountIn);
        }

        // Cross-pair route via quoteAsset (e.g. tokenA -> USDT -> tokenB)
        uint256 quoteMid = valueInQuote(tokenIn, amountIn);
        address outPool = quotePools[tokenOut];
        if (outPool == address(0)) revert UnsupportedPair(tokenIn, tokenOut);
        return _quotePool(outPool, quoteAsset, tokenOut, quoteMid);
    }

    function _quotePool(address pool, address tokenIn, address tokenOut, uint256 amountIn)
        internal
        view
        returns (uint256)
    {
        IHskSwapV3Pool v3 = IHskSwapV3Pool(pool);
        address t0 = v3.token0();
        address t1 = v3.token1();
        if (!((tokenIn == t0 && tokenOut == t1) || (tokenIn == t1 && tokenOut == t0))) {
            revert UnsupportedPair(tokenIn, tokenOut);
        }

        uint160 sqrtPriceX96 = _getReferenceSqrtPriceX96(v3);

        if (sqrtPriceX96 <= type(uint128).max) {
            uint256 ratioX192 = uint256(sqrtPriceX96) * uint256(sqrtPriceX96);
            return tokenIn == t0 ? _mulDiv(ratioX192, amountIn, 1 << 192) : _mulDiv(1 << 192, amountIn, ratioX192);
        } else {
            uint256 ratioX128 = _mulDiv(sqrtPriceX96, sqrtPriceX96, 1 << 64);
            return tokenIn == t0 ? _mulDiv(ratioX128, amountIn, 1 << 128) : _mulDiv(1 << 128, amountIn, ratioX128);
        }
    }

    function _getReferenceSqrtPriceX96(IHskSwapV3Pool v3) internal view returns (uint160) {
        (uint160 spotSqrtX96,,, uint16 cardinality,,,) = v3.slot0();
        if (twapWindow > 0 && cardinality > 1) {
            uint32[] memory secondsAgos = new uint32[](2);
            secondsAgos[0] = twapWindow;
            secondsAgos[1] = 0;
            try v3.observe(secondsAgos) returns (int56[] memory tickCumulatives, uint160[] memory) {
                int56 delta = tickCumulatives[1] - tickCumulatives[0];
                int24 avgTick = int24(delta / int56(uint56(twapWindow)));
                if (delta < 0 && (delta % int56(uint56(twapWindow)) != 0)) {
                    avgTick--;
                }
                return _getSqrtRatioAtTick(avgTick);
            } catch {
                // Pool observation history younger than twapWindow; fall back to spot sqrtPriceX96.
                return spotSqrtX96;
            }
        }
        return spotSqrtX96;
    }

    /// @dev Exact Uniswap V3 TickMath.getSqrtRatioAtTick (Solidity 0.8 checked-safe).
    function _getSqrtRatioAtTick(int24 tick) internal pure returns (uint160 sqrtPriceX96) {
        unchecked {
            uint256 absTick = tick < 0 ? uint256(-int256(tick)) : uint256(int256(tick));
            require(absTick <= 887272, "T");

            uint256 ratio =
                absTick & 0x1 != 0 ? 0xfffcb933bd6fad37aa2d162d1a594001 : 0x100000000000000000000000000000000;
            if (absTick & 0x2 != 0) ratio = (ratio * 0xfff97272373d413259a46990580e213a) >> 128;
            if (absTick & 0x4 != 0) ratio = (ratio * 0xfff2e50f5f656932ef12357cf3c7fdcc) >> 128;
            if (absTick & 0x8 != 0) ratio = (ratio * 0xffe5caca7e10e4e61c3624eaa0941cd0) >> 128;
            if (absTick & 0x10 != 0) ratio = (ratio * 0xffcb9843d60f6159c9db58835c926644) >> 128;
            if (absTick & 0x20 != 0) ratio = (ratio * 0xff973b41fa98c081472e6896dfb254c0) >> 128;
            if (absTick & 0x40 != 0) ratio = (ratio * 0xff2ea16466c96a3843ec78b326b52861) >> 128;
            if (absTick & 0x80 != 0) ratio = (ratio * 0xfe5dee046a99a2a811c461f1969c3053) >> 128;
            if (absTick & 0x100 != 0) ratio = (ratio * 0xfcbe86c7900a88aedcffc83b479aa3a4) >> 128;
            if (absTick & 0x200 != 0) ratio = (ratio * 0xf987a7253ac413176f2b074cf7815e54) >> 128;
            if (absTick & 0x400 != 0) ratio = (ratio * 0xf3392b0822b70005940c7a398e4b70f3) >> 128;
            if (absTick & 0x800 != 0) ratio = (ratio * 0xe7159475a2c29b7443b29c7fa6e889d9) >> 128;
            if (absTick & 0x1000 != 0) ratio = (ratio * 0xd097f3bdfd2022b8845ad8f792aa5825) >> 128;
            if (absTick & 0x2000 != 0) ratio = (ratio * 0xa9f746462d870fdf8a65dc1f90e061e5) >> 128;
            if (absTick & 0x4000 != 0) ratio = (ratio * 0x70d869a156d2a1b890bb3df62baf32f7) >> 128;
            if (absTick & 0x8000 != 0) ratio = (ratio * 0x31be135f97d08fd981231505542fcfa6) >> 128;
            if (absTick & 0x10000 != 0) ratio = (ratio * 0x9aa508b5b7a84e1c677de54f3e99bc9) >> 128;
            if (absTick & 0x20000 != 0) ratio = (ratio * 0x5d6af8dedb81196699c329225ee604) >> 128;
            if (absTick & 0x40000 != 0) ratio = (ratio * 0x2216e584f5fa1ea926041bedfe98) >> 128;
            if (absTick & 0x80000 != 0) ratio = (ratio * 0x48a170391f7dc42444e8fa2) >> 128;

            if (tick > 0) ratio = type(uint256).max / ratio;
            sqrtPriceX96 = uint160((ratio >> 32) + (ratio % (1 << 32) == 0 ? 0 : 1));
        }
    }

    /// @dev 512-bit overflow-safe full precision floor(a * b / denominator).
    function _mulDiv(uint256 a, uint256 b, uint256 denominator) internal pure returns (uint256 result) {
        unchecked {
            uint256 prod0;
            uint256 prod1;
            assembly {
                let mm := mulmod(a, b, not(0))
                prod0 := mul(a, b)
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }
            if (prod1 == 0) {
                require(denominator > 0);
                assembly {
                    result := div(prod0, denominator)
                }
                return result;
            }
            require(denominator > prod1);
            uint256 remainder;
            assembly {
                remainder := mulmod(a, b, denominator)
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }
            uint256 twos = denominator & (~denominator + 1);
            assembly {
                denominator := div(denominator, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;
            uint256 inv = (3 * denominator) ^ 2;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            result = prod0 * inv;
        }
    }
}
