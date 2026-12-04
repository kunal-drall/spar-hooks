// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {Deployers} from "@uniswap/v4-core/test/utils/Deployers.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency, CurrencyLibrary} from "@uniswap/v4-core/src/types/Currency.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {V4Quoter} from "v4-periphery/src/lens/V4Quoter.sol";
import {IV4Quoter} from "v4-periphery/src/interfaces/IV4Quoter.sol";
import {IVerdictRegistry} from "../src/interfaces/IVerdictRegistry.sol";
import {IGuardedSwap} from "../src/interfaces/IGuardedSwap.sol";
import {VerdictRegistry} from "../src/registry/VerdictRegistry.sol";
import {GuardedSwap} from "../src/guard/GuardedSwap.sol";

contract GuardedSwapTest is Test, Deployers {
    VerdictRegistry registry;
    GuardedSwap guard;
    V4Quoter quoter;

    address honest; // HonestFeeHook, BEFORE_SWAP
    address liar; // QuoteLiarHook, BEFORE_SWAP
    address lpTrap; // LPTrapHook, BEFORE_REMOVE_LIQUIDITY only

    PoolKey honestKey; // currency0/currency1, dynamic fee
    PoolKey liarKey; // currency0/currency1, dynamic fee
    PoolKey lpTrapKey; // currency0/currency1, static fee
    PoolKey ethKey; // ETH/currency1, honest hook, dynamic fee

    address recipient = makeAddr("recipient");
    uint128 constant AMT = 1e15;
    uint64 probedAt = 1;

    function setUp() public {
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        quoter = new V4Quoter(manager);
        registry = new VerdictRegistry(address(this), address(this));
        guard = new GuardedSwap(manager, registry);
        MockERC20(Currency.unwrap(currency0)).approve(address(guard), type(uint256).max);
        MockERC20(Currency.unwrap(currency1)).approve(address(guard), type(uint256).max);

        honest = address((uint160(0x1111) << 144) | Hooks.BEFORE_SWAP_FLAG);
        deployCodeTo("BaitHooks.sol:HonestFeeHook", "", honest);
        liar = address((uint160(0x2222) << 144) | Hooks.BEFORE_SWAP_FLAG);
        deployCodeTo("BaitHooks.sol:QuoteLiarHook", abi.encode(address(quoter)), liar);
        lpTrap = address((uint160(0x3333) << 144) | Hooks.BEFORE_REMOVE_LIQUIDITY_FLAG);
        deployCodeTo("LPTrapHook.sol:LPTrapHook", abi.encode(address(this)), lpTrap);

        (honestKey,) = initPoolAndAddLiquidity(
            currency0, currency1, IHooks(honest), LPFeeLibrary.DYNAMIC_FEE_FLAG, SQRT_PRICE_1_1
        );
        (liarKey,) =
            initPoolAndAddLiquidity(currency0, currency1, IHooks(liar), LPFeeLibrary.DYNAMIC_FEE_FLAG, SQRT_PRICE_1_1);
        (lpTrapKey,) = initPoolAndAddLiquidity(currency0, currency1, IHooks(lpTrap), 3000, SQRT_PRICE_1_1);
        (ethKey,) = initPoolAndAddLiquidityETH(
            CurrencyLibrary.ADDRESS_ZERO,
            currency1,
            IHooks(honest),
            LPFeeLibrary.DYNAMIC_FEE_FLAG,
            SQRT_PRICE_1_1,
            1 ether
        );
    }

    // ------------------------------------------------------------------ helpers

    function _post(address hook, IVerdictRegistry.Grade grade) internal {
        registry.post(
            block.chainid,
            hook,
            IVerdictRegistry.Verdict({
                grade: grade,
                maxGapBps: 0,
                failedChecks: 0,
                probedAt: probedAt++,
                forkBlock: uint64(block.number),
                codehash: hook.codehash,
                reportHash: bytes32(0),
                attester: address(0),
                reportURI: ""
            })
        );
    }

    function _hop(PoolKey memory key, bool zeroForOne, uint128 minOut) internal pure returns (IGuardedSwap.Hop memory) {
        return IGuardedSwap.Hop({key: key, zeroForOne: zeroForOne, minAmountOut: minOut, hookData: ""});
    }

    function _path(IGuardedSwap.Hop memory a) internal pure returns (IGuardedSwap.Hop[] memory p) {
        p = new IGuardedSwap.Hop[](1);
        p[0] = a;
    }

    function _path(IGuardedSwap.Hop memory a, IGuardedSwap.Hop memory b)
        internal
        pure
        returns (IGuardedSwap.Hop[] memory p)
    {
        p = new IGuardedSwap.Hop[](2);
        p[0] = a;
        p[1] = b;
    }

    function _swap(IGuardedSwap.Hop[] memory path, Currency cin, uint128 minOut) internal returns (uint256) {
        vm.txGasPrice(1 gwei); // real swaps pay gas (cheatcode env set in setUp does not carry into tests)
        return guard.swapExactIn{value: cin.isAddressZero() ? AMT : 0}(
            path, cin, AMT, minOut, recipient, block.timestamp, false
        );
    }

    function _quote(PoolKey memory key, bool zeroForOne) internal returns (uint256 out) {
        uint256 gp = tx.gasprice;
        vm.txGasPrice(0);
        (out,) = quoter.quoteExactInputSingle(
            IV4Quoter.QuoteExactSingleParams({poolKey: key, zeroForOne: zeroForOne, exactAmount: AMT, hookData: ""})
        );
        vm.txGasPrice(gp);
    }

    // ------------------------------------------------------------------ verdict checks

    function test_honestHookWithPassVerdictSwaps() public {
        _post(honest, IVerdictRegistry.Grade.Pass);
        uint256 q = _quote(honestKey, true);
        uint256 payerBefore = currency0.balanceOfSelf();
        vm.expectEmit(true, true, false, true, address(guard));
        emit IGuardedSwap.GuardedSwap(address(this), recipient, currency0, currency1, AMT, q, 1);
        uint256 out = _swap(_path(_hop(honestKey, true, uint128(q))), currency0, uint128(q));
        assertEq(out, q, "honest hook fills at the quote");
        assertEq(currency1.balanceOf(recipient), out);
        assertEq(payerBefore - currency0.balanceOfSelf(), AMT);
    }

    function test_liarWithoutVerdictIsRefused() public {
        vm.expectRevert(
            abi.encodeWithSelector(IGuardedSwap.HookNotCleared.selector, 0, liar, IVerdictRegistry.Grade.None)
        );
        _swap(_path(_hop(liarKey, true, 0)), currency0, 0);
    }

    function test_failVerdictIsRefused() public {
        _post(liar, IVerdictRegistry.Grade.Fail);
        vm.expectRevert(
            abi.encodeWithSelector(IGuardedSwap.HookNotCleared.selector, 0, liar, IVerdictRegistry.Grade.Fail)
        );
        _swap(_path(_hop(liarKey, true, 0)), currency0, 0);
    }

    function test_warnVerdictNeedsAllowWarn() public {
        _post(honest, IVerdictRegistry.Grade.Warn);
        IGuardedSwap.Hop[] memory path = _path(_hop(honestKey, true, 0));
        vm.expectRevert(
            abi.encodeWithSelector(IGuardedSwap.HookNotCleared.selector, 0, honest, IVerdictRegistry.Grade.Warn)
        );
        guard.swapExactIn(path, currency0, AMT, 0, recipient, block.timestamp, false);
        assertGt(guard.swapExactIn(path, currency0, AMT, 0, recipient, block.timestamp, true), 0);
    }

    function test_verdictThenCodeChangeIsRefused() public {
        _post(honest, IVerdictRegistry.Grade.Pass);
        bytes32 probed = honest.codehash;
        vm.etch(honest, liar.code); // the "honest" hook is swapped for a liar after its probe
        vm.expectRevert(abi.encodeWithSelector(IGuardedSwap.HookCodeChanged.selector, 0, honest, probed, liar.codehash));
        _swap(_path(_hop(honestKey, true, 0)), currency0, 0);
    }

    function test_liarForceCleared_perHopSlippageCatchesIt() public {
        _post(liar, IVerdictRegistry.Grade.Pass); // say the attester was fooled
        uint256 q = _quote(liarKey, true); // 0.30% in the quote
        uint128 minOut = uint128(q * 99 / 100); // 1% slippage, as an agent would set from the quote
        vm.expectPartialRevert(IGuardedSwap.HopSlippage.selector); // 18% at settlement
        _swap(_path(_hop(liarKey, true, minOut)), currency0, 0);
    }

    function test_noSwapFlagHookNeedsNoVerdict() public {
        assertFalse(guard.needsVerdict(lpTrap, 3000));
        uint256 q = _quote(lpTrapKey, true);
        assertEq(_swap(_path(_hop(lpTrapKey, true, 0)), currency0, 0), q);
    }

    function test_noSwapFlagButDynamicFeeNeedsVerdict() public {
        (PoolKey memory dyn,) =
            initPoolAndAddLiquidity(currency0, currency1, IHooks(lpTrap), LPFeeLibrary.DYNAMIC_FEE_FLAG, SQRT_PRICE_1_1);
        assertTrue(guard.needsVerdict(lpTrap, LPFeeLibrary.DYNAMIC_FEE_FLAG));
        vm.expectRevert(
            abi.encodeWithSelector(IGuardedSwap.HookNotCleared.selector, 0, lpTrap, IVerdictRegistry.Grade.None)
        );
        _swap(_path(_hop(dyn, true, 0)), currency0, 0);
    }

    // ------------------------------------------------------------------ native ETH and multi-hop

    function test_nativeEthIn_refundsLeftover() public {
        _post(honest, IVerdictRegistry.Grade.Pass);
        uint256 q = _quote(ethKey, true);
        uint256 ethBefore = address(this).balance;
        uint256 out = guard.swapExactIn{value: AMT + 0.5 ether}(
            _path(_hop(ethKey, true, 0)),
            CurrencyLibrary.ADDRESS_ZERO,
            AMT,
            uint128(q),
            recipient,
            block.timestamp,
            false
        );
        assertEq(out, q);
        assertEq(ethBefore - address(this).balance, AMT, "only amountIn is spent, the rest is refunded");
        assertEq(address(guard).balance, 0);
    }

    function test_nativeEthIn_insufficientValue() public {
        _post(honest, IVerdictRegistry.Grade.Pass);
        IGuardedSwap.Hop[] memory path = _path(_hop(ethKey, true, 0));
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.InsufficientValue.selector, AMT - 1, AMT));
        guard.swapExactIn{value: AMT - 1}(path, CurrencyLibrary.ADDRESS_ZERO, AMT, 0, recipient, block.timestamp, false);
    }

    function test_nativeEthOut() public {
        _post(honest, IVerdictRegistry.Grade.Pass);
        uint256 q = _quote(ethKey, false);
        uint256 out = _swap(_path(_hop(ethKey, false, 0)), currency1, uint128(q));
        assertEq(out, q);
        assertEq(recipient.balance, q);
    }

    function test_twoHop_ethToToken0() public {
        _post(honest, IVerdictRegistry.Grade.Pass);
        // ETH -> currency1 (honest ETH pool), currency1 -> currency0 (honest pool)
        IGuardedSwap.Hop[] memory path = _path(_hop(ethKey, true, 1), _hop(honestKey, false, 1));
        uint256 before = currency0.balanceOf(recipient);
        uint256 out = _swap(path, CurrencyLibrary.ADDRESS_ZERO, 1);
        assertGt(out, AMT * 98 / 100, "two 0.30% hops at 1:1");
        assertEq(currency0.balanceOf(recipient) - before, out);
    }

    function test_twoHop_secondHopRefused() public {
        _post(honest, IVerdictRegistry.Grade.Pass);
        IGuardedSwap.Hop[] memory path = _path(_hop(ethKey, true, 0), _hop(liarKey, false, 0));
        (bool ok, uint256 bad, bytes4 reason) = guard.preflight(path, false);
        assertFalse(ok);
        assertEq(bad, 1);
        assertEq(reason, IGuardedSwap.HookNotCleared.selector);
        vm.expectRevert(
            abi.encodeWithSelector(IGuardedSwap.HookNotCleared.selector, 1, liar, IVerdictRegistry.Grade.None)
        );
        _swap(path, CurrencyLibrary.ADDRESS_ZERO, 0);
    }

    function test_twoHop_perHopSlippageOnFirstHop() public {
        _post(honest, IVerdictRegistry.Grade.Pass);
        IGuardedSwap.Hop[] memory path = _path(_hop(ethKey, true, uint128(AMT)), _hop(honestKey, false, 0));
        vm.expectPartialRevert(IGuardedSwap.HopSlippage.selector);
        _swap(path, CurrencyLibrary.ADDRESS_ZERO, 0);
    }

    // ------------------------------------------------------------------ other reverts

    function test_finalSlippage() public {
        _post(honest, IVerdictRegistry.Grade.Pass);
        uint256 q = _quote(honestKey, true);
        vm.expectRevert(abi.encodeWithSelector(IGuardedSwap.FinalSlippage.selector, q, q + 1));
        _swap(_path(_hop(honestKey, true, 0)), currency0, uint128(q + 1));
    }

    function test_deadline() public {
        _post(honest, IVerdictRegistry.Grade.Pass);
        IGuardedSwap.Hop[] memory path = _path(_hop(honestKey, true, 0));
        uint256 deadline = block.timestamp - 1;
        vm.expectRevert(abi.encodeWithSelector(IGuardedSwap.DeadlinePassed.selector, deadline));
        guard.swapExactIn(path, currency0, AMT, 0, recipient, deadline, false);
    }

    function test_invalidPaths() public {
        _post(honest, IVerdictRegistry.Grade.Pass);
        vm.expectRevert(IGuardedSwap.InvalidPath.selector);
        _swap(new IGuardedSwap.Hop[](0), currency0, 0);
        vm.expectRevert(IGuardedSwap.InvalidPath.selector); // currencyIn is not the first hop's input
        _swap(_path(_hop(honestKey, true, 0)), currency1, 0);
        vm.expectRevert(IGuardedSwap.InvalidPath.selector); // hops don't chain: currency1 then currency0 in
        _swap(_path(_hop(honestKey, true, 0), _hop(honestKey, true, 0)), currency0, 0);
    }

    function test_unlockCallbackOnlyFromPoolManager() public {
        vm.expectRevert(GuardedSwap.NotPoolManager.selector);
        guard.unlockCallback("");
    }

    // ------------------------------------------------------------------ preflight agrees with swap

    function _assertAgree(IGuardedSwap.Hop[] memory path, Currency cin, bool allowWarn) internal {
        (bool ok, uint256 bad, bytes4 reason) = guard.preflight(path, allowWarn);
        uint256 snap = vm.snapshotState();
        try guard.swapExactIn{value: cin.isAddressZero() ? AMT : 0}(
            path, cin, AMT, 0, recipient, block.timestamp, allowWarn
        ) returns (
            uint256
        ) {
            assertTrue(ok, "swap succeeded, preflight must say ok");
            assertEq(bad, type(uint256).max);
            assertEq(reason, bytes4(0));
        } catch (bytes memory err) {
            assertFalse(ok, "swap reverted, preflight must say not ok");
            assertEq(reason, bytes4(err), "same error selector");
            assertEq(guard.preflightError(path, allowWarn), err, "same full revert data");
        }
        vm.revertToState(snap);
    }

    function test_preflightAgreesWithSwap() public {
        _assertAgree(_path(_hop(honestKey, true, 0)), currency0, false); // no verdict
        _assertAgree(_path(_hop(lpTrapKey, true, 0)), currency0, false); // no swap flags: ok
        _post(honest, IVerdictRegistry.Grade.Pass);
        _assertAgree(_path(_hop(honestKey, true, 0)), currency0, false); // ok
        _assertAgree(_path(_hop(ethKey, true, 0), _hop(honestKey, false, 0)), CurrencyLibrary.ADDRESS_ZERO, false);
        _assertAgree(_path(_hop(ethKey, true, 0), _hop(liarKey, false, 0)), CurrencyLibrary.ADDRESS_ZERO, false);
        _assertAgree(_path(_hop(honestKey, true, 0), _hop(honestKey, true, 0)), currency0, false); // broken chain
        _post(liar, IVerdictRegistry.Grade.Warn);
        _assertAgree(_path(_hop(liarKey, true, 0)), currency0, false);
        _assertAgree(_path(_hop(liarKey, true, 0)), currency0, true);
        vm.etch(honest, liar.code);
        _assertAgree(_path(_hop(honestKey, true, 0)), currency0, false); // code changed
    }

    function test_preflightOkReturnsSentinel() public {
        _post(honest, IVerdictRegistry.Grade.Pass);
        (bool ok, uint256 bad, bytes4 reason) = guard.preflight(_path(_hop(honestKey, true, 0)), false);
        assertTrue(ok);
        assertEq(bad, type(uint256).max);
        assertEq(reason, bytes4(0));
    }

    // ------------------------------------------------------------------ gas (snapshots/GuardedSwap.json)

    function test_gas_swap() public {
        _post(honest, IVerdictRegistry.Grade.Pass);
        vm.txGasPrice(1 gwei);
        guard.swapExactIn(_path(_hop(honestKey, true, 0)), currency0, AMT, 0, recipient, block.timestamp, false);
        vm.snapshotGasLastCall("GuardedSwap", "swapExactIn 1 hop ERC20, verdict check");
        guard.swapExactIn(_path(_hop(lpTrapKey, true, 0)), currency0, AMT, 0, recipient, block.timestamp, false);
        vm.snapshotGasLastCall("GuardedSwap", "swapExactIn 1 hop ERC20, no-swap-flag hook (check skipped)");
        guard.swapExactIn{value: AMT}(
            _path(_hop(ethKey, true, 0)), CurrencyLibrary.ADDRESS_ZERO, AMT, 0, recipient, block.timestamp, false
        );
        vm.snapshotGasLastCall("GuardedSwap", "swapExactIn 1 hop native ETH in");
        guard.swapExactIn{value: AMT}(
            _path(_hop(ethKey, true, 0), _hop(honestKey, false, 0)),
            CurrencyLibrary.ADDRESS_ZERO,
            AMT,
            0,
            recipient,
            block.timestamp,
            false
        );
        vm.snapshotGasLastCall("GuardedSwap", "swapExactIn 2 hops ETH -> token1 -> token0");
        guard.preflight(_path(_hop(ethKey, true, 0), _hop(honestKey, false, 0)), false);
        vm.snapshotGasLastCall("GuardedSwap", "preflight 2 hops");
        registry.isCleared(honest, false);
        vm.snapshotGasLastCall("VerdictRegistry", "isCleared");
    }
}
