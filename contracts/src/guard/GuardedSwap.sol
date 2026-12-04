// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {SafeTransferLib} from "solmate/src/utils/SafeTransferLib.sol";
import {ERC20} from "solmate/src/tokens/ERC20.sol";
import {IGuardedSwap} from "../interfaces/IGuardedSwap.sol";
import {IVerdictRegistry} from "../interfaces/IVerdictRegistry.sol";

/// @title GuardedSwap
/// @notice Exact-input v4 swap router that refuses hooks without a passing Spar verdict and enforces min-out on
/// every hop. Hook checks run for the whole path before any swap, in the order IGuardedSwap documents, so
/// `preflight` returns exactly the error selector `swapExactIn` would revert with (slippage aside).
contract GuardedSwap is IGuardedSwap, IUnlockCallback {
    using LPFeeLibrary for uint24;

    /// Hook permissions that let a hook run code during a swap or change its amounts.
    uint160 public constant SWAP_FLAGS = Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
        | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;

    IPoolManager public immutable poolManager;
    IVerdictRegistry public immutable registry;

    error NotPoolManager();
    error InvalidRecipient();
    error InsufficientValue(uint256 value, uint256 amountIn);
    error EthRefundFailed();

    struct CallbackData {
        address payer;
        address recipient;
        Currency currencyIn;
        Currency currencyOut;
        uint128 amountIn;
        uint128 minAmountOut;
        Hop[] path;
    }

    constructor(IPoolManager _poolManager, IVerdictRegistry _registry) {
        poolManager = _poolManager;
        registry = _registry;
    }

    // ------------------------------------------------------------------ swap

    /// @inheritdoc IGuardedSwap
    function swapExactIn(
        Hop[] calldata path,
        Currency currencyIn,
        uint128 amountIn,
        uint128 minAmountOut,
        address recipient,
        uint256 deadline,
        bool allowWarn
    ) external payable returns (uint256 amountOut) {
        if (block.timestamp > deadline) revert DeadlinePassed(deadline);
        if (recipient == address(0)) revert InvalidRecipient();

        (, bytes memory err, Currency currencyOut) = _validate(path, currencyIn, true, allowWarn);
        if (err.length != 0) _revertWith(err);

        if (currencyIn.isAddressZero() && msg.value < amountIn) revert InsufficientValue(msg.value, amountIn);

        bytes memory result = poolManager.unlock(
            abi.encode(
                CallbackData({
                    payer: msg.sender,
                    recipient: recipient,
                    currencyIn: currencyIn,
                    currencyOut: currencyOut,
                    amountIn: amountIn,
                    minAmountOut: minAmountOut,
                    path: path
                })
            )
        );
        uint256 amountPaid;
        (amountPaid, amountOut) = abi.decode(result, (uint256, uint256));

        // Refund unspent native ETH (partial fills, overpayment, or ETH sent with an ERC20 swap).
        uint256 leftover = address(this).balance;
        if (leftover != 0) {
            (bool ok,) = msg.sender.call{value: leftover}("");
            if (!ok) revert EthRefundFailed();
        }

        emit GuardedSwap(msg.sender, recipient, currencyIn, currencyOut, amountPaid, amountOut, path.length);
    }

    /// @dev Runs inside PoolManager.unlock. Swaps every hop, then settles the input and takes the output once
    /// (intermediate currencies net out in the PoolManager's flash accounting).
    function unlockCallback(bytes calldata raw) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        CallbackData memory d = abi.decode(raw, (CallbackData));

        uint256 amount = d.amountIn;
        uint256 paid;
        for (uint256 i; i < d.path.length; ++i) {
            Hop memory hop = d.path[i];
            BalanceDelta delta = poolManager.swap(
                hop.key,
                SwapParams({
                    zeroForOne: hop.zeroForOne,
                    amountSpecified: -int256(amount),
                    sqrtPriceLimitX96: hop.zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
                }),
                hop.hookData
            );
            (int128 inDelta, int128 outDelta) =
                hop.zeroForOne ? (delta.amount0(), delta.amount1()) : (delta.amount1(), delta.amount0());
            if (i == 0) paid = inDelta < 0 ? uint256(int256(-inDelta)) : 0;
            uint256 out = outDelta > 0 ? uint256(int256(outDelta)) : 0;
            if (out < hop.minAmountOut) revert HopSlippage(i, out, hop.minAmountOut);
            amount = out;
        }
        if (amount < d.minAmountOut) revert FinalSlippage(amount, d.minAmountOut);

        if (paid != 0) _settle(d.currencyIn, d.payer, paid);
        if (amount != 0) poolManager.take(d.currencyOut, d.recipient, amount);
        return abi.encode(paid, amount);
    }

    function _settle(Currency currency, address payer, uint256 amount) internal {
        if (currency.isAddressZero()) {
            poolManager.settle{value: amount}();
        } else {
            poolManager.sync(currency);
            SafeTransferLib.safeTransferFrom(ERC20(Currency.unwrap(currency)), payer, address(poolManager), amount);
            poolManager.settle();
        }
    }

    // ------------------------------------------------------------------ checks

    /// @inheritdoc IGuardedSwap
    function preflight(Hop[] calldata path, bool allowWarn)
        external
        view
        returns (bool ok, uint256 badHop, bytes4 reason)
    {
        bytes memory err;
        (badHop, err,) = _validate(path, Currency.wrap(address(0)), false, allowWarn);
        if (err.length == 0) return (true, type(uint256).max, bytes4(0));
        return (false, badHop, bytes4(err));
    }

    /// @notice The full revert data `swapExactIn` would hit on the hook checks (empty if none). Decode it with
    /// this contract's ABI to get the arguments, e.g. the verdict grade in HookNotCleared.
    function preflightError(Hop[] calldata path, bool allowWarn) external view returns (bytes memory err) {
        (, err,) = _validate(path, Currency.wrap(address(0)), false, allowWarn);
    }

    /// @notice True if a hook in a pool with this fee could change a swap's price (so it needs a verdict).
    function needsVerdict(address hook, uint24 fee) public pure returns (bool) {
        return uint160(hook) & SWAP_FLAGS != 0 || fee.isDynamicFee();
    }

    /// @dev Walks the path: currencies must chain, and every hop's hook must pass checks 1-3 of IGuardedSwap.
    /// When `checkIn` is false (preflight) the first hop's input currency is taken as the start.
    function _validate(Hop[] calldata path, Currency currencyIn, bool checkIn, bool allowWarn)
        internal
        view
        returns (uint256 badHop, bytes memory err, Currency cur)
    {
        uint256 n = path.length;
        if (n == 0) return (0, abi.encodeWithSelector(InvalidPath.selector), cur);
        cur = checkIn ? currencyIn : (path[0].zeroForOne ? path[0].key.currency0 : path[0].key.currency1);
        for (uint256 i; i < n; ++i) {
            PoolKey calldata key = path[i].key;
            bool zeroForOne = path[i].zeroForOne;
            if (!((zeroForOne ? key.currency0 : key.currency1) == cur)) {
                return (i, abi.encodeWithSelector(InvalidPath.selector), cur);
            }
            cur = zeroForOne ? key.currency1 : key.currency0;
            err = _checkHook(i, key, allowWarn);
            if (err.length != 0) return (i, err, cur);
        }
        badHop = type(uint256).max;
    }

    function _checkHook(uint256 i, PoolKey calldata key, bool allowWarn) internal view returns (bytes memory) {
        address hook = address(key.hooks);
        // 1. A hook without swap permissions in a static-fee pool cannot change the price.
        if (!needsVerdict(hook, key.fee)) return "";
        // 2. Needs a Pass verdict (or Warn if allowed) for this chain.
        IVerdictRegistry.Verdict memory v = registry.verdictOf(block.chainid, hook);
        if (v.grade != IVerdictRegistry.Grade.Pass && !(allowWarn && v.grade == IVerdictRegistry.Grade.Warn)) {
            return abi.encodeWithSelector(HookNotCleared.selector, i, hook, v.grade);
        }
        // 3. The code must be the code that was probed.
        bytes32 current = hook.codehash;
        if (current != v.codehash) {
            return abi.encodeWithSelector(HookCodeChanged.selector, i, hook, v.codehash, current);
        }
        return "";
    }

    function _revertWith(bytes memory err) internal pure {
        assembly ("memory-safe") {
            revert(add(err, 0x20), mload(err))
        }
    }
}
