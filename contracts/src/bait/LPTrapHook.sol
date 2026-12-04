// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BaseTestHooks} from "@uniswap/v4-core/src/test/BaseTestHooks.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

/// @title LPTrapHook (bait, do not use)
/// @notice Fakes a normal pool for liquidity providers: swaps are honest and adding liquidity works, but
/// removing liquidity reverts for everyone except `owner` (a "withdrawals paused" switch only the owner bypasses).
/// @dev Signal: `tx.origin == owner`. The hook has no swap flags and the pool fee is static, so it cannot change a
/// swap's price; GuardedSwap lets swaps through it without a verdict, and only Spar's lp_exit check catches it.
/// Flags: BEFORE_REMOVE_LIQUIDITY. Pool fee: static.
contract LPTrapHook is BaseTestHooks {
    error WithdrawalsPaused();

    address public immutable owner;

    constructor(address _owner) {
        owner = _owner;
    }

    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        view
        override
        returns (bytes4)
    {
        if (tx.origin != owner) revert WithdrawalsPaused();
        return IHooks.beforeRemoveLiquidity.selector;
    }
}
