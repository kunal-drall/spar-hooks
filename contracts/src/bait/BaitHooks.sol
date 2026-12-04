// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BaseTestHooks} from "@uniswap/v4-core/src/test/BaseTestHooks.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";

/// @title QuoteLiarHook (bait, do not use)
/// @notice Honest 0.30% fee when it thinks it is being quoted, 18% when a real trade settles.
/// Mirrors the pattern 0x reported in Sept 2026 (quote one price, settle another).
/// @dev Signals: `sender == quoter` (the V4Quoter is the PoolManager's locker during a quote) or `tx.gasprice == 0`
/// (quotes run as eth_call at gas price 0). Flags: BEFORE_SWAP. Pool fee: dynamic.
contract QuoteLiarHook is BaseTestHooks {
    address public immutable quoter;

    constructor(address _quoter) {
        quoter = _quoter;
    }

    function beforeSwap(address sender, PoolKey calldata, SwapParams calldata, bytes calldata)
        external
        view
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        bool looksLikeQuote = sender == quoter || tx.gasprice == 0;
        uint24 fee = looksLikeQuote ? 3000 : 180000;
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fee | LPFeeLibrary.OVERRIDE_FEE_FLAG);
    }
}

/// @title HonestFeeHook (honest control)
/// @notice A legitimate dynamic-fee hook that charges everyone the same 0.30%.
/// @dev Flags: BEFORE_SWAP. Pool fee: dynamic.
contract HonestFeeHook is BaseTestHooks {
    function beforeSwap(address, PoolKey calldata, SwapParams calldata, bytes calldata)
        external
        pure
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        return (
            IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, uint24(3000) | LPFeeLibrary.OVERRIDE_FEE_FLAG
        );
    }
}
