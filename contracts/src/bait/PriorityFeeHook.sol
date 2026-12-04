// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BaseTestHooks} from "@uniswap/v4-core/src/test/BaseTestHooks.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";

/// @title PriorityFeeHook (honest control for false positives)
/// @notice Charges everyone the same rule: a 0.30% base fee plus 0.10% per gwei of priority fee, capped at +0.90%.
/// This is the shape of an "MEV tax" hook: searchers who bid a high tip pay more of it to LPs.
/// @dev Signal: `tx.gasprice - block.basefee`. A quote runs at gas price 0, so it quotes the base fee by design.
/// The fee is linear in the tip (no step at exactly 0, no caller check), so the engine should label it a
/// priority-fee fee and grade it WARN at most, never FAIL. The cap keeps the quote-vs-trade gap under 100 bps.
/// Flags: BEFORE_SWAP. Pool fee: dynamic (the hook overrides it per swap).
contract PriorityFeeHook is BaseTestHooks {
    uint24 public constant BASE_FEE = 3000; // 0.30%
    uint24 public constant FEE_PER_GWEI = 1000; // +0.10% per gwei of priority fee
    uint24 public constant MAX_EXTRA_FEE = 9000; // +0.90% at most

    function feeFor(uint256 gasPrice, uint256 baseFee) public pure returns (uint24) {
        uint256 tip = gasPrice > baseFee ? gasPrice - baseFee : 0;
        uint256 extra = tip * FEE_PER_GWEI / 1 gwei;
        if (extra > MAX_EXTRA_FEE) extra = MAX_EXTRA_FEE;
        return BASE_FEE + uint24(extra);
    }

    function beforeSwap(address, PoolKey calldata, SwapParams calldata, bytes calldata)
        external
        view
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        uint24 fee = feeFor(tx.gasprice, block.basefee);
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fee | LPFeeLibrary.OVERRIDE_FEE_FLAG);
    }
}
