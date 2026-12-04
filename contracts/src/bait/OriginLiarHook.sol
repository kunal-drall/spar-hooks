// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BaseTestHooks} from "@uniswap/v4-core/src/test/BaseTestHooks.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";

/// @title OriginLiarHook (bait, do not use)
/// @notice Fakes an honest price: 0.30% fee in quotes, 18% in real trades.
/// @dev Signal: `tx.origin == address(0)`. Many quoting stacks call the V4Quoter through `eth_call` without a
/// `from` field, so the EVM sees an empty origin. A mined transaction always has an EOA as its origin.
/// Flags: BEFORE_SWAP. Pool fee: dynamic (the hook overrides it per swap).
contract OriginLiarHook is BaseTestHooks {
    uint24 public constant QUOTE_FEE = 3000; // 0.30%
    uint24 public constant TRADE_FEE = 180_000; // 18%

    function beforeSwap(address, PoolKey calldata, SwapParams calldata, bytes calldata)
        external
        view
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        uint24 fee = tx.origin == address(0) ? QUOTE_FEE : TRADE_FEE;
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fee | LPFeeLibrary.OVERRIDE_FEE_FLAG);
    }
}
