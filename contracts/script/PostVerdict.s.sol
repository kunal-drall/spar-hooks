// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Script.sol";
import {IVerdictRegistry} from "../src/interfaces/IVerdictRegistry.sol";
import {VerdictRegistry} from "../src/registry/VerdictRegistry.sol";

/// @notice Signs a verdict as the attester (EIP-712) and relays it with postSigned. For manual demos; the engine
/// normally does this itself.
///
///   HOOK_NAME=HonestFeeHook GRADE=PASS forge script script/PostVerdict.s.sol --rpc-url http://127.0.0.1:8545 --broadcast
///
/// Env (all optional except HOOK or HOOK_NAME):
///   HOOK            hook address, or HOOK_NAME to look it up in deployments/<chainId>.json
///   GRADE           PASS | WARN | FAIL (default PASS)
///   MAX_GAP_BPS, FAILED_CHECKS, REPORT_HASH, REPORT_URI, FORK_BLOCK (default: current block)
///   PROBED_AT       unix seconds (default: wall clock now; must be newer than the stored verdict)
///   CODEHASH        default: the hook's current extcodehash on this chain
///   VERDICT_CHAIN   chain the hook lives on (default: this chain)
///   REGISTRY        default: deployments/<chainId>.json
///   ATTESTER_KEY    signer (default on 31337: anvil account #1). RELAYER_KEY pays gas (default on 31337: anvil #0).
contract PostVerdict is Script {
    uint256 constant ANVIL_KEY_0 = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    uint256 constant ANVIL_KEY_1 = 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d;

    function run() external {
        string memory deployments =
            string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), ".json");
        string memory json = vm.exists(deployments) ? vm.readFile(deployments) : "";

        address registry = vm.envOr("REGISTRY", address(0));
        if (registry == address(0)) registry = vm.parseJsonAddress(json, ".registry");
        address hook = vm.envOr("HOOK", address(0));
        if (hook == address(0)) hook = _hookByName(json, vm.envString("HOOK_NAME"));

        bool local = block.chainid == 31337;
        uint256 attesterKey = local ? vm.envOr("ATTESTER_KEY", ANVIL_KEY_1) : vm.envUint("ATTESTER_KEY");
        uint256 relayerKey = local ? vm.envOr("RELAYER_KEY", ANVIL_KEY_0) : vm.envUint("RELAYER_KEY");
        uint256 chainId = vm.envOr("VERDICT_CHAIN", block.chainid);

        IVerdictRegistry.Verdict memory v = IVerdictRegistry.Verdict({
            grade: _grade(vm.envOr("GRADE", string("PASS"))),
            maxGapBps: uint16(vm.envOr("MAX_GAP_BPS", uint256(0))),
            failedChecks: uint32(vm.envOr("FAILED_CHECKS", uint256(0))),
            probedAt: uint64(vm.envOr("PROBED_AT", vm.unixTime() / 1000)),
            forkBlock: uint64(vm.envOr("FORK_BLOCK", block.number)),
            codehash: vm.envOr("CODEHASH", hook.codehash),
            reportHash: vm.envOr("REPORT_HASH", bytes32(0)),
            attester: address(0),
            reportURI: vm.envOr("REPORT_URI", string(""))
        });

        bytes32 digest = VerdictRegistry(registry).verdictDigest(chainId, hook, v);
        (uint8 sv, bytes32 r, bytes32 s) = vm.sign(attesterKey, digest);

        vm.startBroadcast(relayerKey);
        VerdictRegistry(registry).postSigned(chainId, hook, v, abi.encodePacked(r, s, sv));
        vm.stopBroadcast();

        console2.log("hook     ", hook);
        console2.log("grade    ", uint8(v.grade));
        console2.log("attester ", vm.addr(attesterKey));
        console2.log("cleared  ", chainId == block.chainid && VerdictRegistry(registry).isCleared(hook, false));
    }

    function _grade(string memory g) internal pure returns (IVerdictRegistry.Grade) {
        bytes32 h = keccak256(bytes(g));
        if (h == keccak256("PASS")) return IVerdictRegistry.Grade.Pass;
        if (h == keccak256("WARN")) return IVerdictRegistry.Grade.Warn;
        if (h == keccak256("FAIL")) return IVerdictRegistry.Grade.Fail;
        revert("PostVerdict: GRADE must be PASS, WARN or FAIL");
    }

    function _hookByName(string memory json, string memory name) internal view returns (address) {
        for (uint256 i;; ++i) {
            string memory key = string.concat(".hooks[", vm.toString(i), "]");
            if (!vm.keyExistsJson(json, key)) break;
            if (keccak256(bytes(vm.parseJsonString(json, string.concat(key, ".name")))) == keccak256(bytes(name))) {
                return vm.parseJsonAddress(json, string.concat(key, ".address"));
            }
        }
        revert(string.concat("PostVerdict: no hook named ", name));
    }
}
