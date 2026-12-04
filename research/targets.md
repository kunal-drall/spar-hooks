# Real-hook targets for the read-only fork probe run

`research/targets.json` lists real Uniswap v4 hooks from Uniswap/hooklist with at least one live pool each, for `spar scan --from research/targets.json`. **Read-only:** probe these only on local forks. Publish aggregate numbers only. A probe failure here is a measured behaviour difference at one block, not a judgement about the hook's authors.

## Format

```jsonc
{
  "_meta": { ... method, sources, counts, block heights ... },
  "targets": [
    {
      "chainId": 8453, "chain": "base",
      "hook": "0x...", "name": "<hooklist name>",
      "hooklistFile": "https://github.com/Uniswap/hooklist/blob/main/hooks/base/0x....json",
      "role": "probe" | "control-expected-pass",
      "flags": { 14 hooklist flags + "touchesSwaps": true },
      "hooklistProperties": { "dynamicFee", "upgradeable", "requiresCustomSwapData", "vanillaSwap", "swapAccess" },
      "verifiedSource": true,
      "pools": [ {                                  // 1-2 pools, best first; shape matches specs/report.ts PoolRef
        "poolId": "0x...", "currency0": "0x...", "currency1": "0x...", "fee": 8388608, "tickSpacing": 200, "hooks": "0x...",
        "symbol0": "WETH", "symbol1": "XYZ", "decimals0": 18, "decimals1": 18,
        "liquidity": "123...", "sqrtPriceX96": "...", "tick": -123, "lpFee": 10000, "protocolFee": 0,
        "dynamicFee": true, "swapsInSample": 42, "found": "<how the pool was found>"
      } ]
    }
  ],
  "zeroLiquidityActive": [ ...same shape... ]   // pools with swaps but getLiquidity == 0 (see below)
}
```

`probe/src/resolve.ts#findPoolKeys` already walks this shape: every pool object has `currency0`, `currency1`, `fee`, `tickSpacing` and `hooks`, and inherits `chainId` from its target.

## Method

1. **Find active hooked pools.** Three sources:
   - **Swap logs.** Sampled PoolManager `Swap` logs over the last 7 days: Base 10 windows of 4,000 blocks, Unichain 10 windows of 4,000 blocks, Ethereum 12 windows of 250 blocks. That gave 2,321, 375 and 2,336 distinct pools.
   - **GeckoTerminal.** Top Uniswap v4 pools by 24 h volume and tx count (`uniswap-v4-base`, `uniswap-v4-unichain`).
   - **Unichain Initialize history.** The full Unichain Initialize history (12,081 pools) from Blockscout's log API plus an RPC scan of the last ~170k blocks.
2. **Resolve each poolId to a PoolKey** with `PositionManager.poolKeys(bytes25)` (one batched `eth_call` per 10-40 pools) or from the Initialize log itself.
3. **Keep hooks that are in Uniswap/hooklist on the same chain** (`hooklist.json` at main, 5,299 entries on 2026-12-05) and that touch swaps. A hook touches swaps when its hooklist entry has `beforeSwap`, `afterSwap`, `beforeSwapReturnsDelta` or `afterSwapReturnsDelta` set, or `properties.dynamicFee` is true.
4. **Check liquidity.** `StateView.getLiquidity(poolId)` must be > 0 and `getSlot0.sqrtPriceX96` must be != 0 at the build time. Up to 2 pools per hook are kept, ranked by swaps seen in the sample, then by liquidity.
5. **Verify the key.** `keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks)) == poolId` holds for every pool (checked with `cast`); mismatches are dropped (count in `_meta`).
6. **Tidy the list.**
   - Token symbol and decimals come from `symbol()` and `decimals()`; native ETH is `0x0…0`.
   - Pools without swaps in the sample and with obvious test tokens (TKA/TKB, "Test…") were dropped.
   - Ethereum probes are capped at the 25 most active so that the list stays mostly Base and Unichain.

## Controls (`role: "control-expected-pass"`)

These are hooks from widely used, publicly known projects, chosen by hooklist name: Clanker static and dynamic fee hooks, Zora coin/post/creator hooks, Doppler (`DopplerHookInitializer`, `DecayMulticurveInitializerHook`), Flaunch position managers, Renzo, and Uniswap Labs' own `WETHHook`/`WstETHHook` on Ethereum (addresses from Uniswap's deployments.json; they are in `zeroLiquidityActive` because they fill swaps by wrapping, with no LP liquidity). Angstrom is deliberately **not** a control. It is reputable, but its pools are designed to gate swaps. Per Sorella's design, an Angstrom node has to unlock the pool in the block (we did not verify this on a fork). So a plain fork swap may revert, and that is expected behaviour, not a lie. It is listed as a `probe`. "Expected pass" means **we expect the quote to equal the executed trade**. Many of these hooks charge fees or take a cut via return-delta, which is fine as long as the quote shows it. If a control fails, suspect the harness first: router shape, `msgSender()` support, or required hookData. Several are upgradeable (see `hooklistProperties.upgradeable`), so a verdict is only valid for the code hash at that block.

## Caveats

- Liquidity and activity were measured at build time (blocks in `_meta`). Pools can drain; the engine should re-check `getLiquidity` and fall back to the second pool.
- `getLiquidity` is in-range liquidity only. Custom-curve hooks that fill swaps through return-delta (EulerSwap, Bunni, Uniswap's WETHHook) usually show 0 here even when busy. Those that had swaps in the sample are listed separately under `zeroLiquidityActive`; the quote-vs-trade test still applies to them, but pick the swap size from the hook's own reserves, not from `liquidity`.
- Hooks with `swapAccess` other than `none`, or with `requiresCustomSwapData: true`, may revert for a plain swap. That is gating, not a quote/trade lie: record it as "swap reverts for both quote and trade".
- Some hooks call `msgSender()` on the router (the periphery pattern). If our trade router doesn't implement it, the trade can revert while the quote works, which looks like a lie. See `research/hook-signals.md`.
- Hooklist names come from source analysis and submitters; we did not check that names match the projects they suggest beyond hooklist's own review.
