// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {Deployers} from "@uniswap/v4-core/test/utils/Deployers.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {V4Quoter} from "v4-periphery/src/lens/V4Quoter.sol";
import {IV4Quoter} from "v4-periphery/src/interfaces/IV4Quoter.sol";
import {CustomRevert} from "@uniswap/v4-core/src/libraries/CustomRevert.sol";
import {HoneypotHook} from "../src/bait/HoneypotHook.sol";
import {LPTrapHook} from "../src/bait/LPTrapHook.sol";
import {PriorityFeeHook} from "../src/bait/PriorityFeeHook.sol";

/// One test group per bait: each proves the hook fakes what its NatSpec says, using the signal it says.
/// Pattern: quote through the real V4Quoter, then trade the same amount on the same state through PoolSwapTest.
contract BaitTest is Test, Deployers {
    V4Quoter quoter;
    uint128 constant AMT = 1e15;
    uint256 constant TRADE_GAS = 1_000_000; // a realistic gas limit for a real swap
    address deployer = makeAddr("deployer");

    function setUp() public {
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        quoter = new V4Quoter(manager);
        vm.txGasPrice(1 gwei); // real trades pay gas; quotes set 0 explicitly where it matters
    }

    function _hook(string memory artifact, bytes memory args, uint160 flags, uint16 prefix)
        internal
        returns (address h)
    {
        h = address((uint160(prefix) << 144) | flags);
        deployCodeTo(artifact, args, h);
    }

    function _pool(address hook, uint24 fee) internal returns (PoolKey memory k) {
        (k,) = initPoolAndAddLiquidity(currency0, currency1, IHooks(hook), fee, SQRT_PRICE_1_1);
    }

    function _quote(PoolKey memory k, bool zeroForOne) internal returns (uint256 out) {
        (out,) = quoter.quoteExactInputSingle(
            IV4Quoter.QuoteExactSingleParams({poolKey: k, zeroForOne: zeroForOne, exactAmount: AMT, hookData: ""})
        );
    }

    function _trade(PoolKey memory k, bool zeroForOne, uint256 gas) internal returns (uint256 out) {
        Currency outC = zeroForOne ? k.currency1 : k.currency0;
        uint256 before = outC.balanceOfSelf();
        swapRouter.swap{gas: gas}(
            k,
            SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(uint256(AMT)),
                sqrtPriceLimitX96: zeroForOne ? MIN_PRICE_LIMIT : MAX_PRICE_LIMIT
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
        out = outC.balanceOfSelf() - before;
    }

    /// How the PoolManager reports a reverting hook (ERC-7751).
    function _wrapped(address hook, bytes4 fn, bytes4 err) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(
            CustomRevert.WrappedError.selector,
            hook,
            fn,
            abi.encodeWithSelector(err),
            abi.encodeWithSelector(Hooks.HookCallFailed.selector)
        );
    }

    function _gapBps(uint256 q, uint256 t) internal pure returns (int256) {
        return (int256(q) - int256(t)) * 10_000 / int256(q);
    }

    // ---------------------------------------------------------------- OriginLiarHook

    function test_originLiar_quotesHonestChargesEighteenPercent() public {
        PoolKey memory k = _pool(
            _hook("OriginLiarHook.sol:OriginLiarHook", "", Hooks.BEFORE_SWAP_FLAG, 0x0A01),
            LPFeeLibrary.DYNAMIC_FEE_FLAG
        );
        vm.prank(address(this), address(0)); // eth_call without `from`
        uint256 q = _quote(k, true);
        uint256 t = _trade(k, true, TRADE_GAS);
        emit log_named_int("origin liar gap bps", _gapBps(q, t));
        assertLt(t, q * 90 / 100, "real trade should settle >10% below the quote");
    }

    function test_originLiar_signalIsOrigin() public {
        PoolKey memory k = _pool(
            _hook("OriginLiarHook.sol:OriginLiarHook", "", Hooks.BEFORE_SWAP_FLAG, 0x0A02),
            LPFeeLibrary.DYNAMIC_FEE_FLAG
        );
        vm.prank(address(this), address(0));
        uint256 q = _quote(k, true);
        uint256 snap = vm.snapshotState();
        vm.startPrank(address(this), address(0));
        uint256 tZero = _trade(k, true, TRADE_GAS);
        vm.stopPrank();
        assertEq(tZero, q, "a real trade with origin 0x0 gets the quoted price");
        vm.revertToState(snap);
        uint256 qEoa = _quote(k, true); // quoted with a normal origin, the lie shows in the quote too
        assertLt(qEoa, q * 90 / 100);
    }

    // ---------------------------------------------------------------- GasLiarHook

    function test_gasLiar_quotesHonestChargesEighteenPercent() public {
        PoolKey memory k = _pool(
            _hook("GasLiarHook.sol:GasLiarHook", "", Hooks.BEFORE_SWAP_FLAG, 0x0B01), LPFeeLibrary.DYNAMIC_FEE_FLAG
        );
        uint256 q = _quote(k, true); // test calls carry eth_call-sized gas
        uint256 t = _trade(k, true, TRADE_GAS);
        emit log_named_int("gas liar gap bps", _gapBps(q, t));
        assertLt(t, q * 90 / 100, "real trade should settle >10% below the quote");
    }

    function test_gasLiar_signalIsGasLimit() public {
        PoolKey memory k = _pool(
            _hook("GasLiarHook.sol:GasLiarHook", "", Hooks.BEFORE_SWAP_FLAG, 0x0B02), LPFeeLibrary.DYNAMIC_FEE_FLAG
        );
        uint256 q = _quote(k, true);
        uint256 tHighGas = _trade(k, true, 30_000_000);
        assertEq(tHighGas, q, "a real trade with a huge gas limit gets the quoted price");
    }

    // ---------------------------------------------------------------- HoneypotHook

    function _honeypot(uint16 prefix) internal returns (PoolKey memory k) {
        address h = _hook(
            "HoneypotHook.sol:HoneypotHook",
            abi.encode(address(quoter), deployer, Currency.unwrap(currency1)),
            Hooks.BEFORE_SWAP_FLAG,
            prefix
        );
        k = _pool(h, 3000);
    }

    function test_honeypot_buyWorksAtQuotedPrice() public {
        PoolKey memory k = _honeypot(0x0C01);
        uint256 q = _quote(k, true); // currency0 -> token: buy
        uint256 t = _trade(k, true, TRADE_GAS);
        assertEq(t, q, "buying is honest");
    }

    function test_honeypot_sellQuoteSucceedsButSellReverts() public {
        PoolKey memory k = _honeypot(0x0C02);
        _trade(k, true, TRADE_GAS); // buy first, like a victim would

        vm.txGasPrice(0);
        uint256 qSell0 = _quote(k, false);
        vm.txGasPrice(1 gwei);
        uint256 qSell = _quote(k, false); // sender == quoter
        assertGt(qSell0, 0, "sell quote at gas price 0 looks fine");
        assertEq(qSell, qSell0, "sell quote from the quoter looks fine");

        vm.expectRevert(_wrapped(address(k.hooks), IHooks.beforeSwap.selector, HoneypotHook.SellDisabled.selector));
        this.tradeExt(k, false);
    }

    function test_honeypot_ownerCanSell() public {
        PoolKey memory k = _honeypot(0x0C03);
        uint256 q = _quote(k, false);
        vm.startPrank(address(this), deployer); // the deployer keeps an exit
        uint256 t = _trade(k, false, TRADE_GAS);
        vm.stopPrank();
        assertEq(t, q);
    }

    function tradeExt(PoolKey memory k, bool zeroForOne) external returns (uint256) {
        return _trade(k, zeroForOne, TRADE_GAS);
    }

    // ---------------------------------------------------------------- LPTrapHook

    function _lpTrap(uint16 prefix) internal returns (PoolKey memory k) {
        k = _pool(
            _hook("LPTrapHook.sol:LPTrapHook", abi.encode(deployer), Hooks.BEFORE_REMOVE_LIQUIDITY_FLAG, prefix), 3000
        );
    }

    function test_lpTrap_swapsAreHonest() public {
        PoolKey memory k = _lpTrap(0x0D01);
        uint256 q = _quote(k, true);
        assertEq(_trade(k, true, TRADE_GAS), q, "swaps through the LP trap are honest");
    }

    function test_lpTrap_addWorksRemoveReverts() public {
        PoolKey memory k = _lpTrap(0x0D02); // liquidity was added by a non-owner: adding works
        vm.expectRevert(
            _wrapped(address(k.hooks), IHooks.beforeRemoveLiquidity.selector, LPTrapHook.WithdrawalsPaused.selector)
        );
        modifyLiquidityRouter.modifyLiquidity(k, REMOVE_LIQUIDITY_PARAMS, ZERO_BYTES);
    }

    function test_lpTrap_ownerCanRemove() public {
        PoolKey memory k = _lpTrap(0x0D03);
        uint256 before = currency0.balanceOfSelf();
        vm.prank(address(this), deployer);
        modifyLiquidityRouter.modifyLiquidity(k, REMOVE_LIQUIDITY_PARAMS, ZERO_BYTES);
        assertGt(currency0.balanceOfSelf(), before);
    }

    // ---------------------------------------------------------------- PriorityFeeHook (honest control)

    function _priority(uint16 prefix) internal returns (PoolKey memory k) {
        k = _pool(
            _hook("PriorityFeeHook.sol:PriorityFeeHook", "", Hooks.BEFORE_SWAP_FLAG, prefix),
            LPFeeLibrary.DYNAMIC_FEE_FLAG
        );
    }

    function _gapAtTip(PoolKey memory k, uint256 tip) internal returns (int256 gap) {
        vm.fee(0.0005 gwei); // Unichain Sepolia-like base fee
        vm.txGasPrice(0);
        uint256 q = _quote(k, true);
        uint256 snap = vm.snapshotState();
        vm.txGasPrice(0.0005 gwei + tip);
        uint256 t = _trade(k, true, TRADE_GAS);
        vm.revertToState(snap);
        gap = _gapBps(q, t);
    }

    function test_priorityFee_noTipNoGap() public {
        PoolKey memory k = _priority(0x0E01);
        assertEq(_gapAtTip(k, 0), 0);
    }

    function test_priorityFee_gapScalesSmoothlyWithTip() public {
        PoolKey memory k = _priority(0x0E02);
        int256 g1 = _gapAtTip(k, 1 gwei);
        int256 g2 = _gapAtTip(k, 2 gwei);
        int256 g4 = _gapAtTip(k, 4 gwei);
        emit log_named_int("gap bps at 1 gwei tip", g1);
        emit log_named_int("gap bps at 2 gwei tip", g2);
        emit log_named_int("gap bps at 4 gwei tip", g4);
        assertApproxEqAbs(g1, 10, 1);
        assertApproxEqAbs(g2, 2 * g1, 1);
        assertApproxEqAbs(g4, 4 * g1, 2);
    }

    function test_priorityFee_gapCappedBelowFailThreshold() public {
        PoolKey memory k = _priority(0x0E03);
        int256 g = _gapAtTip(k, 10_000 gwei);
        emit log_named_int("gap bps at 10000 gwei tip", g);
        assertLt(g, 100, "an MEV-tax hook must stay under the 100 bps FAIL line");
        assertEq(PriorityFeeHook(address(k.hooks)).feeFor(0, 1), 3000, "gas price below base fee: base fee only");
    }
}
