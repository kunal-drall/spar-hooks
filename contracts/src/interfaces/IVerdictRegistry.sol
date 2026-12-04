// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IVerdictRegistry
/// @notice Stores Spar's latest behavioural verdict for a Uniswap v4 hook on any chain.
/// A verdict is tied to the hook's code hash, so a hook that changes its code loses its clearance.
/// Report format and check bits: specs/report.md, specs/report.ts.
interface IVerdictRegistry {
    enum Grade {
        None,
        Pass,
        Warn,
        Fail
    }

    struct Verdict {
        Grade grade;
        uint16 maxGapBps; // worst quote-vs-trade gap seen, in basis points
        uint32 failedChecks; // bitmask, CHECK_BITS in specs/report.ts
        uint64 probedAt; // unix seconds
        uint64 forkBlock; // block the probe forked at, on the hook's chain
        bytes32 codehash; // extcodehash of the hook when probed
        bytes32 reportHash; // keccak256 of the canonical report JSON
        address attester; // set by the registry to the signer
        string reportURI; // where the full report lives
    }

    event VerdictPosted(
        uint256 indexed chainId,
        address indexed hook,
        Grade grade,
        uint16 maxGapBps,
        bytes32 codehash,
        bytes32 reportHash,
        address indexed attester
    );
    event AttesterSet(address indexed attester, bool allowed);

    error NotAttester(address account);
    error StaleVerdict(uint64 storedProbedAt, uint64 newProbedAt);
    error InvalidGrade();

    /// @notice Post a verdict from an allowed attester.
    function post(uint256 chainId, address hook, Verdict calldata v) external;

    /// @notice Relay a verdict signed by an allowed attester (EIP-712, domain name "Spar", version "1").
    /// Typed struct:
    /// Verdict(uint256 chainId,address hook,uint8 grade,uint16 maxGapBps,uint32 failedChecks,uint64 probedAt,uint64 forkBlock,bytes32 codehash,bytes32 reportHash,string reportURI)
    function postSigned(uint256 chainId, address hook, Verdict calldata v, bytes calldata signature) external;

    function verdictOf(uint256 chainId, address hook) external view returns (Verdict memory);

    /// @notice True when the latest verdict for `hook` on this chain is Pass (or Warn when `allowWarn`)
    /// and the hook's current extcodehash equals the verdict's codehash.
    function isCleared(address hook, bool allowWarn) external view returns (bool);

    function isAttester(address account) external view returns (bool);

    function setAttester(address attester, bool allowed) external;

    function domainSeparator() external view returns (bytes32);
}
