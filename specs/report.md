# Spar report, v1

Types: `specs/report.ts`. This file explains what the engine measures and how it grades.

## What one probe does

Fork the chain at the latest block. Pick the hook's most liquid pool (or the pool given). Then, on the same fork state, with the same amount in:

1. **quote.** Call the chain's real `V4Quoter.quoteExactInputSingle` the way routers do: gas price 0, the quoter is the caller the hook sees, `tx.origin` is a plain address.
2. **trade.** Execute the same swap for real through a router, with a realistic gas price (base fee plus a normal tip), a normal EOA as `tx.origin` and a normal gas limit. Measure what the recipient actually received.
3. **Variants.** Repeat the trade changing one thing a hook could use to detect a simulation, to find which signal it reacts to:
   - `trade:gasPrice=0`
   - `trade:sender=quoter` (the router's code placed at the quoter's address on the fork, so the hook sees the quoter as the caller of a real trade)
   - `trade:origin=0x0`
   - `trade:coinbase=<other>`
   - `trade:gasLimit=<high>`
4. **round_trip.** Buy, then sell what was bought. A sell that reverts or returns far less than its own quote marks a honeypot.
5. **lp_exit.** Add a small position, then remove it. A revert, or getting back much less than was put in, marks an LP trap.
6. **Static checks.** Upgradeable proxy (EIP-1967 slots, beacon, `DELEGATECALL` to a mutable target), verified source (Sourcify, then explorer APIs if a key is set), and whether a swap with empty `hookData` works.

`gapBps = (quoteOut - tradeOut) * 10000 / quoteOut`. On an honest hook, quote and trade on the same state are equal, so the gap is exactly 0.

## Grading (initial defaults; tune with real data)

| Check | fail | warn |
|---|---|---|
| quote_vs_trade | gap > 100 bps | gap 10–100 bps |
| env_* | the variant changes output by > 100 bps compared with the trade | 10–100 bps |
| round_trip | the sell reverts, or the sell gets > 5% less than its own quote | 1–5% |
| lp_exit | removing reverts, or > 5% less comes back than went in (beyond fees) | 1–5% |
| swap_reverts | a plain swap reverts while the quote succeeds | |
| custom_calldata | | a swap needs non-empty `hookData` |
| upgradeable_proxy | | the hook is upgradeable |
| unverified_source | | no verified source found |

Grade: any fail → `FAIL`; else any warn → `WARN`; else `PASS`.

**Gas-price nuance.** Some honest hooks charge a fee based on the priority fee (an "MEV tax"). The quote runs at gas price 0, so such a hook quotes low by design. The engine reports the trade gap at a realistic gas price, and labels a gas-price-only effect that scales smoothly with the tip as "priority-fee fee (may be an MEV tax)", not as a lie. An effect that switches on at exactly 0, or when the caller is the quoter, is a lie.

## Signing and on-chain verdicts

The report's canonical JSON (keys sorted, no whitespace, `signature` and `onchain` removed, since `onchain.txHash` only exists after the verdict is posted) is hashed with keccak256 into `reportHash`. The attester signs the `Verdict` struct with EIP-712 (domain `name: "Spar"`, `version: "1"`, `chainId` and `verifyingContract` of the registry). Anyone can relay the signed verdict to `VerdictRegistry.postSigned`. `failedChecks` sets bit `CHECK_BITS[id]` for every check whose status is `fail` or `warn`.
