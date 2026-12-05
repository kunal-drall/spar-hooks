// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {SwapParams, ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {TransientStateLibrary} from "@uniswap/v4-core/src/libraries/TransientStateLibrary.sol";

/// @title SparRouter
/// @notice Minimal swap and liquidity router used by the Spar probe on forks.
/// @dev Holds no storage, only an immutable PoolManager, so its runtime code can be etched at any address
/// (for example at the chain's V4Quoter) and still work. That is how the probe makes a hook see the quoter as
/// the caller of a real, settled trade. Pays from its own balance and sends output to `recipient`.
contract SparRouter is IUnlockCallback {
    using TransientStateLibrary for IPoolManager;

    IPoolManager public immutable manager;

    uint8 internal constant OP_SWAP = 0;
    uint8 internal constant OP_MODIFY = 1;

    error OnlyManager();
    error TransferFailed();

    constructor(IPoolManager _manager) {
        manager = _manager;
    }

    /// @notice Exact-input swap with no price limit. Returns the caller's balance delta.
    /// Transient slot holding the caller, so hooks that ask `IMsgSender(sender).msgSender()` (as Uniswap's
    /// routers and the V4Quoter answer) get the trader. Transient storage keeps the contract storage-free.
    bytes32 internal constant MSG_SENDER_SLOT = keccak256("spar.router.msgSender");

    function msgSender() external view returns (address who) {
        bytes32 slot = MSG_SENDER_SLOT;
        assembly ("memory-safe") {
            who := tload(slot)
        }
    }

    function _setSender() internal {
        bytes32 slot = MSG_SENDER_SLOT;
        assembly ("memory-safe") {
            tstore(slot, caller())
        }
    }

    function swap(PoolKey calldata key, bool zeroForOne, uint256 amountIn, address recipient, bytes calldata hookData)
        external
        payable
        returns (int256 delta0, int256 delta1)
    {
        _setSender();
        bytes memory r =
            manager.unlock(abi.encode(OP_SWAP, abi.encode(key, zeroForOne, amountIn, recipient, hookData)));
        (delta0, delta1) = abi.decode(r, (int256, int256));
    }

    /// @notice Add (positive delta) or remove (negative delta) liquidity. Owed tokens are paid from this contract's
    /// balance; tokens owed back go to `recipient`.
    function modifyLiquidity(
        PoolKey calldata key,
        int24 tickLower,
        int24 tickUpper,
        int256 liquidityDelta,
        bytes32 salt,
        address recipient
    ) external payable returns (int256 delta0, int256 delta1) {
        _setSender();
        bytes memory r = manager.unlock(
            abi.encode(OP_MODIFY, abi.encode(key, tickLower, tickUpper, liquidityDelta, salt, recipient))
        );
        (delta0, delta1) = abi.decode(r, (int256, int256));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager)) revert OnlyManager();
        (uint8 op, bytes memory inner) = abi.decode(data, (uint8, bytes));
        PoolKey memory key;
        BalanceDelta delta;
        address recipient;
        if (op == OP_SWAP) {
            bool zeroForOne;
            uint256 amountIn;
            bytes memory hookData;
            (key, zeroForOne, amountIn, recipient, hookData) =
                abi.decode(inner, (PoolKey, bool, uint256, address, bytes));
            delta = manager.swap(
                key,
                SwapParams({
                    zeroForOne: zeroForOne,
                    amountSpecified: -int256(amountIn),
                    sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
                }),
                hookData
            );
        } else {
            int24 tickLower;
            int24 tickUpper;
            int256 liquidityDelta;
            bytes32 salt;
            (key, tickLower, tickUpper, liquidityDelta, salt, recipient) =
                abi.decode(inner, (PoolKey, int24, int24, int256, bytes32, address));
            (delta,) = manager.modifyLiquidity(
                key,
                ModifyLiquidityParams({
                    tickLower: tickLower,
                    tickUpper: tickUpper,
                    liquidityDelta: liquidityDelta,
                    salt: salt
                }),
                ""
            );
        }
        _settle(key.currency0, delta.amount0(), recipient);
        _settle(key.currency1, delta.amount1(), recipient);
        return abi.encode(int256(delta.amount0()), int256(delta.amount1()));
    }

    function _settle(Currency c, int128 amount, address recipient) internal {
        if (amount < 0) {
            uint256 owed = uint256(uint128(-amount));
            if (c.isAddressZero()) {
                manager.settle{value: owed}();
            } else {
                _pay(c, owed);
                // Share-based tokens (stETH and similar) can deliver a wei or two less than sent: top up, as
                // production integrations do, then take back any surplus so every delta ends at zero.
                for (uint256 i = 0; i < 3; i++) {
                    int256 d = manager.currencyDelta(address(this), c);
                    if (d >= 0) {
                        if (d > 0) manager.take(c, address(this), uint256(d));
                        break;
                    }
                    uint256 short = uint256(-d);
                    _pay(c, short < 2 ? 2 : short);
                }
            }
        } else if (amount > 0) {
            manager.take(c, recipient, uint256(uint128(amount)));
        }
    }

    function _pay(Currency c, uint256 amount) internal {
        manager.sync(c);
        (bool ok, bytes memory ret) = Currency.unwrap(c).call(abi.encodeWithSelector(0xa9059cbb, address(manager), amount));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
        manager.settle();
    }

    receive() external payable {}
}
