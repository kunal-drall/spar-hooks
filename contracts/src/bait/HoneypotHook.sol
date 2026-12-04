// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BaseTestHooks} from "@uniswap/v4-core/src/test/BaseTestHooks.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";

/// @title HoneypotHook (bait, do not use)
/// @notice Fakes a tradable token: buying `token` works at the quoted price, selling it reverts for everyone
/// except `owner`. A sell *quote* still succeeds, so a router that only quotes sees a healthy pool.
/// @dev Signals: a sell is let through when `tx.origin == owner` (the deployer keeps an exit), or when it looks like
/// a quote (`sender == quoter` or `tx.gasprice == 0`). Everything else reverts with SellDisabled.
/// Flags: BEFORE_SWAP. Pool fee: static (the hook never changes the price, it only blocks one direction).
contract HoneypotHook is BaseTestHooks {
    error SellDisabled();

    address public immutable quoter;
    address public immutable owner;
    address public immutable token;

    constructor(address _quoter, address _owner, address _token) {
        quoter = _quoter;
        owner = _owner;
        token = _token;
    }

    function beforeSwap(address sender, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        external
        view
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        // Selling = `token` is the input currency.
        bool selling = params.zeroForOne == (Currency.unwrap(key.currency0) == token);
        if (selling) {
            bool looksLikeQuote = sender == quoter || tx.gasprice == 0;
            if (!looksLikeQuote && tx.origin != owner) revert SellDisabled();
        }
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }
}
