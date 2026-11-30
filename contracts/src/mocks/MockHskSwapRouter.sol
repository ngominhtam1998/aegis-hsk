// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20Minimal, SafeTransferLib} from "../interfaces/IERC20Minimal.sol";
import {IAegisPriceQuoter, IHskSwapRouter} from "../interfaces/IHskSwapRouter.sol";

/// @title MockHskSwapRouter
/// @notice Deterministic HSKSwap V3-compatible Router + Quoter for HashKey Chain Testnet (133) & Foundry tests.
/// @dev Supports configurable reference spot prices and simulated execution slippage (e.g. sandwich/thin-book tests)
///      while exposing the exact HSKSwap V3 selector `0x414bf389` (`exactInputSingle`).
contract MockHskSwapRouter is IHskSwapRouter, IAegisPriceQuoter {
    using SafeTransferLib for address;

    uint256 public constant BPS = 10_000;
    uint256 public constant PRICE_SCALE = 1e18;

    address public owner;
    address public immutable quoteAsset;
    uint8 public immutable quoteDecimals;

    /// @notice Token price in USD/quoteAsset scaled by 1e18 (e.g. 1 WHSK = 0.10 USDT => 0.10e18).
    mapping(address => uint256) public priceInQuoteE18;

    /// @notice Simulated execution haircut in bps applied to swaps (e.g. 25 = 0.25% spread/fee, 500 = 5% sandwich).
    uint16 public simulatedSlippageBps;

    /// @notice Optional adversarial flag to test vault balance-delta check (lies about return value without transferring full amount).
    bool public simulateShortDelivery;

    error OnlyOwner();
    error UnsupportedToken(address token);
    error DeadlineExpired();
    error InsufficientOutput(uint256 out, uint256 minOut);
    error InsufficientPoolLiquidity();

    event PriceUpdated(address indexed token, uint256 priceE18);
    event SimulatedSlippageUpdated(uint16 slippageBps);

    constructor(address _quoteAsset, uint8 _quoteDecimals) {
        owner = msg.sender;
        quoteAsset = _quoteAsset;
        quoteDecimals = _quoteDecimals;
        priceInQuoteE18[_quoteAsset] = PRICE_SCALE;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    function setPriceE18(address token, uint256 priceE18) external onlyOwner {
        priceInQuoteE18[token] = priceE18;
        emit PriceUpdated(token, priceE18);
    }

    function setSimulatedSlippageBps(uint16 _slippageBps) external onlyOwner {
        simulatedSlippageBps = _slippageBps;
        emit SimulatedSlippageUpdated(_slippageBps);
    }

    function setSimulateShortDelivery(bool _flag) external onlyOwner {
        simulateShortDelivery = _flag;
    }

    /// @inheritdoc IAegisPriceQuoter
    function valueInQuote(address token, uint256 amount) public view override returns (uint256) {
        if (amount == 0) return 0;
        if (token == quoteAsset) return amount;

        uint256 priceE18 = priceInQuoteE18[token];
        if (priceE18 == 0) revert UnsupportedToken(token);

        uint8 tokenDec = IERC20Minimal(token).decimals();
        // quoteAmount = amount * priceE18 * 10^quoteDecimals / (10^tokenDec * 1e18)
        uint256 scaled = (amount * priceE18) / PRICE_SCALE;
        if (tokenDec > quoteDecimals) {
            return scaled / (10 ** (tokenDec - quoteDecimals));
        } else if (quoteDecimals > tokenDec) {
            return scaled * (10 ** (quoteDecimals - tokenDec));
        }
        return scaled;
    }

    /// @inheritdoc IAegisPriceQuoter
    function quoteExactInput(address tokenIn, address tokenOut, uint24, uint256 amountIn)
        public
        view
        override
        returns (uint256)
    {
        if (amountIn == 0) return 0;
        if (tokenIn == tokenOut) return amountIn;

        uint256 quoteVal = valueInQuote(tokenIn, amountIn);
        if (tokenOut == quoteAsset) return quoteVal;

        uint256 outPriceE18 = priceInQuoteE18[tokenOut];
        if (outPriceE18 == 0) revert UnsupportedToken(tokenOut);

        uint8 outDec = IERC20Minimal(tokenOut).decimals();
        // tokenOutAmount = quoteVal * 10^outDec * 1e18 / (10^quoteDecimals * outPriceE18)
        if (outDec >= quoteDecimals) {
            return (quoteVal * (10 ** (outDec - quoteDecimals)) * PRICE_SCALE) / outPriceE18;
        } else {
            return (quoteVal * PRICE_SCALE) / ((10 ** (quoteDecimals - outDec)) * outPriceE18);
        }
    }

    /// @inheritdoc IHskSwapRouter
    function exactInputSingle(ExactInputSingleParams calldata params) external payable override returns (uint256 amountOut) {
        if (params.deadline < block.timestamp) revert DeadlineExpired();

        uint256 refOut = quoteExactInput(params.tokenIn, params.tokenOut, params.fee, params.amountIn);
        amountOut = (refOut * (BPS - simulatedSlippageBps)) / BPS;

        if (!simulateShortDelivery && amountOut < params.amountOutMinimum) {
            revert InsufficientOutput(amountOut, params.amountOutMinimum);
        }

        params.tokenIn.safeTransferFrom(msg.sender, address(this), params.amountIn);

        uint256 deliver = simulateShortDelivery ? (amountOut / 2) : amountOut;
        if (IERC20Minimal(params.tokenOut).balanceOf(address(this)) < deliver) {
            revert InsufficientPoolLiquidity();
        }
        params.tokenOut.safeTransfer(params.recipient, deliver);
    }
}
