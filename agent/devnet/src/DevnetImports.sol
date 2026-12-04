// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Pulls in everything agent/devnet/setup.ts deploys, so `forge build` emits their artifacts.
import {PoolManager} from "@uniswap/v4-core/src/PoolManager.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {V4Quoter} from "v4-periphery/src/lens/V4Quoter.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {QuoteLiarHook, HonestFeeHook} from "spar/bait/BaitHooks.sol";
import {HoneypotHook} from "spar/bait/HoneypotHook.sol";
import {LPTrapHook} from "spar/bait/LPTrapHook.sol";
import {VerdictRegistry} from "spar/registry/VerdictRegistry.sol";
import {GuardedSwap} from "spar/guard/GuardedSwap.sol";
