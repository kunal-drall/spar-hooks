// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IVerdictRegistry} from "../interfaces/IVerdictRegistry.sol";

/// @title VerdictRegistry
/// @notice Spar's on-chain record of the latest behavioural verdict per (chain, hook).
/// Attesters (Spar engines) post verdicts directly or sign them off-chain (EIP-712) for anyone to relay.
/// A verdict clears a hook only while the hook's code hash still matches the code that was probed.
contract VerdictRegistry is IVerdictRegistry, EIP712, Ownable {
    /// @dev Typed struct from IVerdictRegistry. `attester` is not signed: the registry sets it to the signer.
    bytes32 public constant VERDICT_TYPEHASH = keccak256(
        "Verdict(uint256 chainId,address hook,uint8 grade,uint16 maxGapBps,uint32 failedChecks,uint64 probedAt,uint64 forkBlock,bytes32 codehash,bytes32 reportHash,string reportURI)"
    );

    mapping(address account => bool allowed) public isAttester;
    mapping(uint256 chainId => mapping(address hook => Verdict)) internal _verdicts;

    constructor(address owner_, address attester_) EIP712("Spar", "1") Ownable(owner_) {
        if (attester_ != address(0)) _setAttester(attester_, true);
    }

    // ------------------------------------------------------------------ attesters

    function setAttester(address attester, bool allowed) external onlyOwner {
        _setAttester(attester, allowed);
    }

    function _setAttester(address attester, bool allowed) internal {
        isAttester[attester] = allowed;
        emit AttesterSet(attester, allowed);
    }

    // ------------------------------------------------------------------ posting

    function post(uint256 chainId, address hook, Verdict calldata v) external {
        if (!isAttester[msg.sender]) revert NotAttester(msg.sender);
        _store(chainId, hook, v, msg.sender);
    }

    function postSigned(uint256 chainId, address hook, Verdict calldata v, bytes calldata signature) external {
        address signer = ECDSA.recover(verdictDigest(chainId, hook, v), signature);
        if (!isAttester[signer]) revert NotAttester(signer);
        _store(chainId, hook, v, signer);
    }

    /// @notice The EIP-712 digest an attester signs for `postSigned`. Lets off-chain signers check their encoding.
    function verdictDigest(uint256 chainId, address hook, Verdict calldata v) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                VERDICT_TYPEHASH,
                chainId,
                hook,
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
        return _hashTypedDataV4(structHash);
    }

    function _store(uint256 chainId, address hook, Verdict calldata v, address attester) internal {
        if (v.grade == Grade.None) revert InvalidGrade();
        Verdict storage s = _verdicts[chainId][hook];
        // Strictly newer only: also makes every signed verdict single-use.
        if (v.probedAt <= s.probedAt) revert StaleVerdict(s.probedAt, v.probedAt);
        s.grade = v.grade;
        s.maxGapBps = v.maxGapBps;
        s.failedChecks = v.failedChecks;
        s.probedAt = v.probedAt;
        s.forkBlock = v.forkBlock;
        s.codehash = v.codehash;
        s.reportHash = v.reportHash;
        s.attester = attester;
        s.reportURI = v.reportURI;
        emit VerdictPosted(chainId, hook, v.grade, v.maxGapBps, v.codehash, v.reportHash, attester);
    }

    // ------------------------------------------------------------------ reads

    function verdictOf(uint256 chainId, address hook) external view returns (Verdict memory) {
        return _verdicts[chainId][hook];
    }

    function isCleared(address hook, bool allowWarn) external view returns (bool) {
        Verdict storage v = _verdicts[block.chainid][hook];
        Grade g = v.grade;
        if (g != Grade.Pass && !(allowWarn && g == Grade.Warn)) return false;
        return hook.codehash == v.codehash;
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }
}
