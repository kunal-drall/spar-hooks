# Feedback for Uniswap

What we hit while building Spar (a red team for v4 hooks) on Uniswap v4, the V4Quoter, Unichain Sepolia and the Trading API docs during ETHGlobal Agentic Markets, Dec 2026.

## What worked well

- **v4-core test utilities.** `Deployers`, `PoolSwapTest`, `PoolModifyLiquidityTest` and `BaseTestHooks` let us write a quote-versus-trade test in under an hour. Our first bait hook was caught by a 60-line test.
- **Deployed test routers on testnets.** `PoolSwapTest` and `PoolModifyLiquidityTest` on Unichain Sepolia meant our demo used the real PoolManager and V4Quoter, not mocks.
- **Trading API route detail.** Quote responses list each `v4-pool` hop with its `hooks` address, fee and tick spacing, so an agent can check every hook before it calls `/swap`.
- **The deployments page.** Every address we used had code, and every periphery contract's `poolManager()` matched.

## Friction, with suggestions

1. **Simulations are detectable, and that includes gas estimation.** A hook can tell a quote from a trade by `tx.gasprice == 0`, by the V4Quoter being the caller, or by `tx.origin == 0`. `eth_estimateGas` also runs at gas price 0, so a hook that charges more on real trades makes gas estimates too low: our demo agent's swap ran out of gas until we set the gas limit by hand.
   *Suggestion:* say this in the Quoter and hooks docs, and have the SDK and Trading API simulate with a realistic gas price and a non-zero origin.

2. **Per-hop slippage is optional on multi-hop swaps.** A bad hook in the middle of a route is only caught by the final min-out.
   *Suggestion:* make per-hop minimums the default in the Universal Router's v4 actions and in the SDK.

3. **Finding a hook's pools takes a log scan.** `hooks` is not indexed in the PoolManager's `Initialize` event, and the subgraph needs an API key. We find the hook's deploy block, then scan `Initialize` logs from there.
   *Suggestion:* a public "pools by hook" endpoint, or indexing `hooks` in a future event.

4. **The hook list records code properties, not behaviour.** Uniswap/hooklist has merged 5,394 hook PRs and closed 85. Its schema has `dynamicFee`, `upgradeable`, `requiresCustomSwapData`, `vanillaSwap` and `swapAccess`, but nothing on whether a hook treats quotes and trades the same.
   *Suggestion:* an optional `behaviour` block (grade, worst quote-to-trade gap, report hash, date) that external testers can fill in.

5. **Trading API: no way to exclude one hook.** `hooksOptions` turns hooked pools on or off as a group. An agent that has flagged one hook can't exclude only that one.
   *Suggestion:* a per-request hook allowlist or denylist parameter.

6. **Unichain Sepolia fork trap.** On Unichain Sepolia, all ten default anvil accounts are EIP-7702-delegated to a contract that forwards any ETH they receive. Forking the chain for tests silently drains them.
   *Suggestion:* a note in the Unichain testing docs.

7. **Custom-curve hooks report zero liquidity.** Pools whose hook runs its own curve show 0 in `StateView.getLiquidity`, so tools can't size a test swap from it.
   *Suggestion:* document this, or let hooks expose a "virtual liquidity" view.
