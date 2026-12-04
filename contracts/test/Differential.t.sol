// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {Deployers} from "@uniswap/v4-core/test/utils/Deployers.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {V4Quoter} from "v4-periphery/src/lens/V4Quoter.sol";
import {IV4Quoter} from "v4-periphery/src/interfaces/IV4Quoter.sol";

contract DifferentialTest is Test, Deployers {
    V4Quoter quoter;
    uint128 constant AMT = 1e15;

    function setUp() public {
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        quoter = new V4Quoter(manager);
    }

    /// The probe: same pool, same block, same amount. Once as a quote, once as a real trade.
    function _probe(address hook) internal returns (uint256 quoted, uint256 settled) {
        (PoolKey memory k,) =
            initPoolAndAddLiquidity(currency0, currency1, IHooks(hook), LPFeeLibrary.DYNAMIC_FEE_FLAG, SQRT_PRICE_1_1);
        vm.txGasPrice(0);
        (quoted,) = quoter.quoteExactInputSingle(
            IV4Quoter.QuoteExactSingleParams({poolKey: k, zeroForOne: true, exactAmount: AMT, hookData: ""})
        );
        vm.txGasPrice(1 gwei);
        uint256 before = currency1.balanceOfSelf();
        swapRouter.swap(
            k,
            SwapParams({
                zeroForOne: true,
                amountSpecified: -int256(uint256(AMT)),
                sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
        settled = currency1.balanceOfSelf() - before;
        emit log_named_uint("quoted out ", quoted);
        emit log_named_uint("settled out", settled);
        emit log_named_uint("gap (bps)  ", quoted > settled ? (quoted - settled) * 10_000 / quoted : 0);
    }

    function _at(uint160 prefix) internal pure returns (address) {
        return address((prefix << 144) | uint160(Hooks.BEFORE_SWAP_FLAG));
    }

    function test_catchesQuoteLiar() public {
        address h = _at(0x1111);
        deployCodeTo("BaitHooks.sol:QuoteLiarHook", abi.encode(address(quoter)), h);
        (uint256 q, uint256 s) = _probe(h);
        assertLt(s, q * 90 / 100, "liar should settle >10% below quote");
    }

    function test_passesHonestHook() public {
        address h = _at(0x2222);
        deployCodeTo("BaitHooks.sol:HonestFeeHook", "", h);
        (uint256 q, uint256 s) = _probe(h);
        assertEq(s, q, "honest hook: settle must equal quote");
    }
}
