// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BaseTestHooks} from "@uniswap/v4-core/src/test/BaseTestHooks.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";

/// Bait: honest 0.30% fee when it thinks it is being quoted, 18% when a real trade settles.
/// Mirrors the pattern 0x reported in Sept 2026 (quote one price, settle another).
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

/// Control: a legitimate dynamic-fee hook that charges everyone the same.
contract HonestFeeHook is BaseTestHooks {
    function beforeSwap(address, PoolKey calldata, SwapParams calldata, bytes calldata)
        external
        pure
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, uint24(3000) | LPFeeLibrary.OVERRIDE_FEE_FLAG);
    }
}
