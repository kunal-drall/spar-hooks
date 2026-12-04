// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IVerdictRegistry} from "../src/interfaces/IVerdictRegistry.sol";
import {VerdictRegistry} from "../src/registry/VerdictRegistry.sol";
import {HonestFeeHook} from "../src/bait/BaitHooks.sol";

contract VerdictRegistryTest is Test {
    VerdictRegistry registry;
    uint256 attesterPk = 0xA11CE;
    address attester;
    address stranger = makeAddr("stranger");
    address hook;

    event VerdictPosted(
        uint256 indexed chainId,
        address indexed hook,
        IVerdictRegistry.Grade grade,
        uint16 maxGapBps,
        bytes32 codehash,
        bytes32 reportHash,
        address indexed attester
    );

    function setUp() public {
        attester = vm.addr(attesterPk);
        registry = new VerdictRegistry(address(this), attester);
        hook = address(new HonestFeeHook());
    }

    function _verdict(IVerdictRegistry.Grade g, uint64 probedAt)
        internal
        view
        returns (IVerdictRegistry.Verdict memory v)
    {
        v = IVerdictRegistry.Verdict({
            grade: g,
            maxGapBps: 0,
            failedChecks: 0,
            probedAt: probedAt,
            forkBlock: 123,
            codehash: hook.codehash,
            reportHash: keccak256("report"),
            attester: address(0),
            reportURI: "http://localhost:8787/api/reports/31337:hook:123"
        });
    }

    /// Independent EIP-712 encoding (what the engine does with viem's signTypedData).
    function _digest(uint256 chainId, address h, IVerdictRegistry.Verdict memory v) internal view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Spar"),
                keccak256("1"),
                block.chainid,
                address(registry)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "Verdict(uint256 chainId,address hook,uint8 grade,uint16 maxGapBps,uint32 failedChecks,uint64 probedAt,uint64 forkBlock,bytes32 codehash,bytes32 reportHash,string reportURI)"
                ),
                chainId,
                h,
                uint8(v.grade),
                v.maxGapBps,
                v.failedChecks,
                v.probedAt,
                v.forkBlock,
                v.codehash,
                v.reportHash,
                keccak256(bytes(v.reportURI))
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    function _sign(uint256 pk, uint256 chainId, address h, IVerdictRegistry.Verdict memory v)
        internal
        view
        returns (bytes memory)
    {
        (uint8 sv, bytes32 r, bytes32 s) = vm.sign(pk, _digest(chainId, h, v));
        return abi.encodePacked(r, s, sv);
    }

    // ------------------------------------------------------------------ post

    function test_post_byAttester() public {
        IVerdictRegistry.Verdict memory v = _verdict(IVerdictRegistry.Grade.Pass, 1000);
        v.attester = stranger; // ignored: the registry records the real poster
        vm.expectEmit(address(registry));
        emit VerdictPosted(block.chainid, hook, IVerdictRegistry.Grade.Pass, 0, hook.codehash, v.reportHash, attester);
        vm.prank(attester);
        registry.post(block.chainid, hook, v);

        IVerdictRegistry.Verdict memory got = registry.verdictOf(block.chainid, hook);
        assertEq(uint8(got.grade), uint8(IVerdictRegistry.Grade.Pass));
        assertEq(got.probedAt, 1000);
        assertEq(got.forkBlock, 123);
        assertEq(got.codehash, hook.codehash);
        assertEq(got.attester, attester);
        assertEq(got.reportURI, v.reportURI);
        assertTrue(registry.isCleared(hook, false));
    }

    function test_post_rejectsNonAttester() public {
        vm.expectRevert(abi.encodeWithSelector(IVerdictRegistry.NotAttester.selector, stranger));
        vm.prank(stranger);
        registry.post(block.chainid, hook, _verdict(IVerdictRegistry.Grade.Pass, 1000));
    }

    function test_post_rejectsGradeNone() public {
        vm.expectRevert(IVerdictRegistry.InvalidGrade.selector);
        vm.prank(attester);
        registry.post(block.chainid, hook, _verdict(IVerdictRegistry.Grade.None, 1000));
    }

    function test_post_rejectsStale() public {
        vm.startPrank(attester);
        registry.post(block.chainid, hook, _verdict(IVerdictRegistry.Grade.Fail, 1000));
        vm.expectRevert(abi.encodeWithSelector(IVerdictRegistry.StaleVerdict.selector, 1000, 1000));
        registry.post(block.chainid, hook, _verdict(IVerdictRegistry.Grade.Pass, 1000));
        vm.expectRevert(abi.encodeWithSelector(IVerdictRegistry.StaleVerdict.selector, 1000, 999));
        registry.post(block.chainid, hook, _verdict(IVerdictRegistry.Grade.Pass, 999));
        registry.post(block.chainid, hook, _verdict(IVerdictRegistry.Grade.Pass, 1001)); // newer replaces
        vm.stopPrank();
        assertEq(uint8(registry.verdictOf(block.chainid, hook).grade), uint8(IVerdictRegistry.Grade.Pass));
    }

    // ------------------------------------------------------------------ postSigned

    function test_domainSeparator_matchesSpec() public view {
        bytes32 expected = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Spar"),
                keccak256("1"),
                block.chainid,
                address(registry)
            )
        );
        assertEq(registry.domainSeparator(), expected);
    }

    function test_postSigned_relayedByAnyone() public {
        IVerdictRegistry.Verdict memory v = _verdict(IVerdictRegistry.Grade.Warn, 2000);
        v.maxGapBps = 42;
        v.failedChecks = 1 << 1; // env_gas_price
        bytes memory sig = _sign(attesterPk, block.chainid, hook, v);
        assertEq(registry.verdictDigest(block.chainid, hook, v), _digest(block.chainid, hook, v));

        vm.prank(stranger); // the relayer pays gas, the signer is the attester
        registry.postSigned(block.chainid, hook, v, sig);

        IVerdictRegistry.Verdict memory got = registry.verdictOf(block.chainid, hook);
        assertEq(got.attester, attester);
        assertEq(got.maxGapBps, 42);
        assertEq(got.failedChecks, 2);
        assertFalse(registry.isCleared(hook, false), "Warn is not cleared by default");
        assertTrue(registry.isCleared(hook, true), "Warn is cleared when allowed");
    }

    function test_postSigned_forAnotherChain() public {
        address remoteHook = address(0xBEEF);
        IVerdictRegistry.Verdict memory v = _verdict(IVerdictRegistry.Grade.Pass, 2000);
        registry.postSigned(8453, remoteHook, v, _sign(attesterPk, 8453, remoteHook, v));
        assertEq(registry.verdictOf(8453, remoteHook).attester, attester);
        assertFalse(registry.isCleared(remoteHook, false), "isCleared only looks at this chain");
    }

    function test_postSigned_rejectsNonAttesterSigner() public {
        uint256 otherPk = 0xB0B;
        IVerdictRegistry.Verdict memory v = _verdict(IVerdictRegistry.Grade.Pass, 2000);
        bytes memory sig = _sign(otherPk, block.chainid, hook, v);
        vm.expectRevert(abi.encodeWithSelector(IVerdictRegistry.NotAttester.selector, vm.addr(otherPk)));
        registry.postSigned(block.chainid, hook, v, sig);
    }

    function test_postSigned_rejectsTamperedVerdict() public {
        IVerdictRegistry.Verdict memory v = _verdict(IVerdictRegistry.Grade.Fail, 2000);
        bytes memory sig = _sign(attesterPk, block.chainid, hook, v);
        v.grade = IVerdictRegistry.Grade.Pass; // a relayer tries to upgrade a FAIL
        vm.expectPartialRevert(IVerdictRegistry.NotAttester.selector);
        registry.postSigned(block.chainid, hook, v, sig);
    }

    function test_postSigned_rejectsReplay() public {
        IVerdictRegistry.Verdict memory v = _verdict(IVerdictRegistry.Grade.Pass, 2000);
        bytes memory sig = _sign(attesterPk, block.chainid, hook, v);
        registry.postSigned(block.chainid, hook, v, sig);
        vm.expectRevert(abi.encodeWithSelector(IVerdictRegistry.StaleVerdict.selector, 2000, 2000));
        registry.postSigned(block.chainid, hook, v, sig);
    }

    function test_postSigned_rejectsOldVerdictOverNewer() public {
        IVerdictRegistry.Verdict memory oldPass = _verdict(IVerdictRegistry.Grade.Pass, 2000);
        bytes memory oldSig = _sign(attesterPk, block.chainid, hook, oldPass);
        IVerdictRegistry.Verdict memory newFail = _verdict(IVerdictRegistry.Grade.Fail, 3000);
        registry.postSigned(block.chainid, hook, newFail, _sign(attesterPk, block.chainid, hook, newFail));
        vm.expectRevert(abi.encodeWithSelector(IVerdictRegistry.StaleVerdict.selector, 3000, 2000));
        registry.postSigned(block.chainid, hook, oldPass, oldSig);
    }

    // ------------------------------------------------------------------ isCleared

    function test_isCleared_failAndNoneNeverCleared() public {
        assertFalse(registry.isCleared(hook, true), "no verdict");
        vm.prank(attester);
        registry.post(block.chainid, hook, _verdict(IVerdictRegistry.Grade.Fail, 1000));
        assertFalse(registry.isCleared(hook, true), "Fail");
    }

    function test_isCleared_falseAfterCodeChange() public {
        vm.prank(attester);
        registry.post(block.chainid, hook, _verdict(IVerdictRegistry.Grade.Pass, 1000));
        assertTrue(registry.isCleared(hook, false));
        vm.etch(hook, hex"6080604052600080fd"); // the hook's code changes after the probe
        assertFalse(registry.isCleared(hook, false), "new code needs a new verdict");
    }

    // ------------------------------------------------------------------ attesters

    function test_setAttester_onlyOwner() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vm.prank(stranger);
        registry.setAttester(stranger, true);
    }

    function test_setAttester_revoke() public {
        assertTrue(registry.isAttester(attester));
        registry.setAttester(attester, false);
        assertFalse(registry.isAttester(attester));
        vm.expectRevert(abi.encodeWithSelector(IVerdictRegistry.NotAttester.selector, attester));
        vm.prank(attester);
        registry.post(block.chainid, hook, _verdict(IVerdictRegistry.Grade.Pass, 1000));
    }
}
