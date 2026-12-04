// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
// Imported so their artifacts exist for deployCodeTo in local mode. Sources: contracts/src/bait (contracts stream).
import {QuoteLiarHook, HonestFeeHook} from "bait/BaitHooks.sol";
import {OriginLiarHook} from "bait/OriginLiarHook.sol";
import {GasLiarHook} from "bait/GasLiarHook.sol";
import {HoneypotHook} from "bait/HoneypotHook.sol";
import {LPTrapHook} from "bait/LPTrapHook.sol";
import {PriorityFeeHook} from "bait/PriorityFeeHook.sol";

/// Local-mode catalogue of bait hooks: artifact, constructor args, address flags, pool fee, address prefix.
abstract contract LocalBaits {
    struct Bait {
        string artifact;
        bytes args;
        uint160 flags;
        uint24 fee;
        uint16 prefix;
    }

    error UnknownBait(string name);

    function _bait(string memory name, address quoter, address token, address owner)
        internal
        pure
        returns (Bait memory b)
    {
        bytes32 n = keccak256(bytes(name));
        uint24 dyn = LPFeeLibrary.DYNAMIC_FEE_FLAG;
        if (n == keccak256("QuoteLiarHook")) {
            return Bait("BaitHooks.sol:QuoteLiarHook", abi.encode(quoter), Hooks.BEFORE_SWAP_FLAG, dyn, 0x1111);
        }
        if (n == keccak256("HonestFeeHook")) {
            return Bait("BaitHooks.sol:HonestFeeHook", "", Hooks.BEFORE_SWAP_FLAG, dyn, 0x2222);
        }
        if (n == keccak256("OriginLiarHook")) {
            return Bait("OriginLiarHook.sol:OriginLiarHook", "", Hooks.BEFORE_SWAP_FLAG, dyn, 0x0A01);
        }
        if (n == keccak256("GasLiarHook")) {
            return Bait("GasLiarHook.sol:GasLiarHook", "", Hooks.BEFORE_SWAP_FLAG, dyn, 0x6A51);
        }
        if (n == keccak256("HoneypotHook")) {
            return Bait(
                "HoneypotHook.sol:HoneypotHook", abi.encode(quoter, owner, token), Hooks.BEFORE_SWAP_FLAG, 3000, 0x4011
            );
        }
        if (n == keccak256("LPTrapHook")) {
            return Bait("LPTrapHook.sol:LPTrapHook", abi.encode(owner), Hooks.BEFORE_REMOVE_LIQUIDITY_FLAG, 3000, 0x1B7A);
        }
        if (n == keccak256("PriorityFeeHook")) {
            return Bait("PriorityFeeHook.sol:PriorityFeeHook", "", Hooks.BEFORE_SWAP_FLAG, dyn, 0x9F1E);
        }
        revert UnknownBait(name);
    }
}
