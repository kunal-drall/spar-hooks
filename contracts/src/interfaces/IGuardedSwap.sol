// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IVerdictRegistry} from "./IVerdictRegistry.sol";

/// @title IGuardedSwap
/// @notice A v4 swap router that refuses hooks without a passing Spar verdict.
/// For every hop it checks, in order:
///  1. If the hook can't touch swaps (no beforeSwap / afterSwap / return-delta flags and a static fee), skip the check.
///  2. Otherwise the registry must hold a Pass verdict (or Warn when the caller allows it) for this chain and hook.
///  3. The hook's current extcodehash must equal the verdict's codehash.
///  4. The hop's output must be at least its own minAmountOut (per-hop slippage, which Uniswap's router leaves optional).
/// Then the final output must be at least minAmountOut.
interface IGuardedSwap {
    struct Hop {
        PoolKey key;
        bool zeroForOne;
        uint128 minAmountOut; // per-hop floor, in the hop's output token
        bytes hookData;
    }

    error HookNotCleared(uint256 hopIndex, address hook, IVerdictRegistry.Grade grade);
    error HookCodeChanged(uint256 hopIndex, address hook, bytes32 verdictCodehash, bytes32 currentCodehash);
    error HopSlippage(uint256 hopIndex, uint256 amountOut, uint256 minAmountOut);
    error FinalSlippage(uint256 amountOut, uint256 minAmountOut);
    error DeadlinePassed(uint256 deadline);
    error InvalidPath();

    event GuardedSwap(
        address indexed sender,
        address indexed recipient,
        Currency currencyIn,
        Currency currencyOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 hops
    );

    /// @notice Exact-input swap along `path`, starting with `currencyIn`.
    /// Native ETH in: send `amountIn` as msg.value. ERC20 in: approve this contract first.
    function swapExactIn(
        Hop[] calldata path,
        Currency currencyIn,
        uint128 amountIn,
        uint128 minAmountOut,
        address recipient,
        uint256 deadline,
        bool allowWarn
    ) external payable returns (uint256 amountOut);

    /// @notice What swapExactIn would refuse, without trading. For agents and UIs.
    /// @return ok True if every hop passes the hook checks (slippage is not simulated).
    /// @return badHop Index of the first refused hop (type(uint256).max if ok).
    /// @return reason The custom error selector the swap would revert with, or 0.
    function preflight(Hop[] calldata path, bool allowWarn)
        external
        view
        returns (bool ok, uint256 badHop, bytes4 reason);

    function registry() external view returns (IVerdictRegistry);
}
