# Spar contracts

Foundry project: bait hooks, `VerdictRegistry`, `GuardedSwap`, tests and the demo deploy. Frozen interfaces live in
`src/interfaces/` (`IVerdictRegistry.sol`, `IGuardedSwap.sol`).

```bash
forge test                      # 51 tests, local, no fork
script/demo-local.sh up         # anvil fork of Unichain Sepolia on :8545 (chain id 31337) + deploy + smoke check
script/demo-local.sh verdict HonestFeeHook PASS   # sign as anvil #1 and post a verdict by hand
script/demo-local.sh down
```

## Contracts and where they use Uniswap v4

| Contract | What it does | v4 touch points |
|---|---|---|
| `src/guard/GuardedSwap.sol` | Exact-in multi-hop router that refuses hooks without a passing verdict and enforces min-out on every hop | `poolManager.unlock` L72; `unlockCallback` L100; `poolManager.swap` per hop L108 (price limits L113); per-hop min-out L121, final min-out L124; `take` L127; `settle{value}` / `sync` + `settle` L133-137; swap-permission bits from `Hooks` L26; dynamic-fee test `LPFeeLibrary.isDynamicFee` L163; verdict + codehash check L194-199 |
| `src/registry/VerdictRegistry.sol` | Latest verdict per (chainId, hook), tied to the hook's code hash; EIP-712 signed verdicts | `isCleared` compares `hook.codehash` L97; signed relay L44-45; digest helper `verdictDigest` L51; stale check L74 |
| `src/bait/BaitHooks.sol` | `QuoteLiarHook` (0.30% if `sender == quoter` or gas price 0, else 18%) and `HonestFeeHook` | `beforeSwap` L23 / L39; signal L29; per-swap LP fee override (`OVERRIDE_FEE_FLAG`) L31 |
| `src/bait/OriginLiarHook.sol` | 0.30% if `tx.origin == 0x0` (eth_call without `from`), else 18% | `beforeSwap` L20, signal L26, fee override L27 |
| `src/bait/GasLiarHook.sol` | 0.30% if `gasleft() > 8,000,000` (eth_call gas), else 18% | `beforeSwap` L22, signal L28, fee override L29 |
| `src/bait/HoneypotHook.sol` | Buying works; selling reverts unless `tx.origin == owner`; sell quotes still succeed | `beforeSwap` L30, quote detection L39, sell block L40 |
| `src/bait/LPTrapHook.sol` | Swaps honest; removing liquidity reverts unless `tx.origin == owner` | `beforeRemoveLiquidity` L24, block L30 |
| `src/bait/PriorityFeeHook.sol` | Honest control: 0.30% + 0.10% per gwei of tip, capped at +0.90% (MEV-tax shape; should grade WARN at most) | `beforeSwap` L30, fee from `tx.gasprice - block.basefee` L36, fee override L37 |
| `script/DeployDemo.s.sol` | Demo environment on the real Unichain Sepolia v4 contracts | CREATE2 salt mining against `Hooks.ALL_HOOK_MASK` L211-225; `PoolManager.initialize` L194; liquidity via `PoolModifyLiquidityTest.modifyLiquidity` L200 |
| `script/PostVerdict.s.sol` | Sign a verdict as the attester and relay it with `postSigned` | |
| `test/Differential.t.sol` | The original proof: same pool, same block, quote vs trade | `V4Quoter.quoteExactInputSingle` vs `PoolSwapTest.swap`, L27 |

## Rules GuardedSwap enforces (IGuardedSwap)

For every hop, before any swap: the currencies must chain (`InvalidPath`); a hook with none of beforeSwap, afterSwap,
beforeSwapReturnsDelta or afterSwapReturnsDelta **and** a static fee skips the verdict check (`needsVerdict`);
otherwise the registry must hold Pass (or Warn with `allowWarn`) for `block.chainid` (`HookNotCleared`) and the
hook's current `extcodehash` must equal the verdict's (`HookCodeChanged`). During the swap each hop must return at
least its `minAmountOut` (`HopSlippage`), then the total at least `minAmountOut` (`FinalSlippage`). `preflight` and
`preflightError` run the same validation code, so they return exactly what the swap would revert with (slippage
aside). Extra errors beyond the interface: `InvalidRecipient`, `InsufficientValue(value, amountIn)`,
`NotPoolManager`, `EthRefundFailed`.

## Demo environment (`deployments/31337.json`)

`script/demo-local.sh up` forks Unichain Sepolia (`FORK_URL`, default `https://sepolia.unichain.org`) as chain
31337 on port 8545 and deploys with anvil account #0. Shape:

```jsonc
{
  "chainId": 31337, "forkOf": 1301, "deployBlock": 0, "deployer": "0x..", "attester": "0x..",
  "poolManager": "0x..", "quoter": "0x..", "stateView": "0x..", "poolSwapTest": "0x..",
  "poolModifyLiquidityTest": "0x..", "permit2": "0x..",
  "registry": "0x..", "guardedSwap": "0x..", "token": "0x..", "tokenSymbol": "SPRT", "tokenDecimals": 18,
  "hooks": [{
    "name": "QuoteLiarHook", "kind": "liar" /* | honeypot | lptrap | honest */,
    "expect": "FAIL" /* | PASS | PASS_OR_WARN */, "signal": "human-readable trigger",
    "address": "0x..", "flags": 128, "needsVerdict": true, "liquidity": "1000000000000000000000",
    "poolId": "0x..",
    "poolKey": {"currency0": "0x0000000000000000000000000000000000000000", "currency1": "<SPRT>",
                "fee": 8388608, "tickSpacing": 60, "hooks": "0x.."}
  }]
}
```

Every pool is native ETH / SPRT at about 998 SPRT per ETH, full-range liquidity. The QuoteLiar pool is 10x deeper
than the others, so a router that picks the best quote picks it. SPRT is a `MockERC20` with a public `mint`.

Gotchas:
- On Unichain Sepolia all ten default anvil accounts carry an EIP-7702 delegation to an ETH sweeper. On the fork,
  `demo-local.sh` clears that code and refills 10,000 ETH; anything else that forks this chain must do the same
  (`anvil_setCode <account> 0x`) or ETH sent to those accounts is forwarded away.
- `demo-local.sh` pins the deployer's nonce on the fork, so addresses are the same on every run.
- HoneypotHook and LPTrapHook exempt `tx.origin == deployer` (anvil #0); probe from any other account.
- A failing hook surfaces as v4's `WrappedError(hook, selector, reason, HookCallFailed)`.

Unichain Sepolia (1301): `DeployDemo` reads `PRIVATE_KEY` (and optional `ATTESTER`) from `contracts/.env`
(see `.env.example`); the team runs that broadcast.
