// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BaseTestHooks} from "@uniswap/v4-core/src/test/BaseTestHooks.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";

/// @title GasLiarHook (bait, do not use)
/// @notice Fakes an honest price: 0.30% fee in quotes, 18% in real trades.
/// @dev Signal: `gasleft()`. Nodes run `eth_call` with a very large gas allowance (the block gas limit or the
/// node's RPC gas cap, tens of millions), while a real swap is sent with a gas limit of a few hundred thousand.
/// Anything above QUOTE_GAS_THRESHOLD is treated as a simulation.
/// Flags: BEFORE_SWAP. Pool fee: dynamic (the hook overrides it per swap).
contract GasLiarHook is BaseTestHooks {
    uint24 public constant QUOTE_FEE = 3000; // 0.30%
    uint24 public constant TRADE_FEE = 180_000; // 18%
    uint256 public constant QUOTE_GAS_THRESHOLD = 8_000_000;

    function beforeSwap(address, PoolKey calldata, SwapParams calldata, bytes calldata)
        external
        view
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        uint24 fee = gasleft() > QUOTE_GAS_THRESHOLD ? QUOTE_FEE : TRADE_FEE;
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fee | LPFeeLibrary.OVERRIDE_FEE_FLAG);
    }
}
