# Spar

**A red team for Uniswap v4 hooks.** Spar runs the same swap twice on a fork of the chain, once the way a quote runs and once as a real trade, and measures the gap. A hook that quotes one price and charges another shows up as a gap in basis points. The verdict is signed, posted on-chain and bound to the hook's code hash, and a router (`GuardedSwap`) refuses hooks that haven't passed.

Built for ETHGlobal Agentic Markets (Dec 2026), Uniswap track.

**Live demo: [spar-hooks.vercel.app](https://spar-hooks.vercel.app).** It replays the reports the engine recorded for the seven bait hooks, plus the real-hook totals. To probe a hook yourself, [run it locally](#run-it).

## Why

A v4 hook can run code on every swap, and it can tell a simulation from a real trade: quotes run at gas price 0, with the V4Quoter as the caller, often with an empty `tx.origin` and a huge gas limit. A hook that checks any of these can quote a 0.30% fee and charge 18%. Wallets and routers set min-out from the quote, and AI trading agents trust it outright.

This is happening in the wild. 0x [analysed 84,163 hooks](https://0x.org/post/uniswap-v4-hooks-were-a-mistake) on six chains and classed 54.2% as malicious and 26.4% as likely malicious (the vendor's own figures). Enso's [Toxic Pools report](https://blog.enso.build/toxic-pools/) (July 2026) found an Ethereum pool that priced honestly only when `tx.origin` or `tx.gasprice` was 0, the way simulations run: 129,070 real swaps got less than quoted. The same report found a Polygon v4 hook that charged about 98.9% when gas price was above 100 gwei. Spar's variants include the zero gas price and empty `tx.origin` switches these cases used.

Nothing in Uniswap's own stack checks behaviour today. Uniswap's hook list records code properties (`dynamicFee`, `upgradeable`, …) and has merged 5,394 hook PRs. The Trading API can switch hooked pools on or off, but can't exclude a single hook. Spar fills that gap.

| On our local fork, 0.1 ETH → SPRT | Quoted | Received | |
|---|---|---|---|
| Naive agent, best quote, plain router | 99.18 | **81.62** | lost 17.7% to a quote-lying hook |
| Spar agent, vets every hook, `GuardedSwap` | 96.45 | **96.45** | exact; it skipped 5 bad hooks |
| Liar forced through `GuardedSwap` | | reverts | `HookNotCleared(0, hook, FAIL)` |

## What it catches

Seven bait hooks, each graded on a fork of Unichain Sepolia in about 2 s:

| Hook | Grade | What Spar found |
|---|---|---|
| QuoteLiar | FAIL, 1,775 bps | honest fee only at gas price 0 or with the V4Quoter as caller |
| OriginLiar | FAIL, 1,775 bps | honest fee only when `tx.origin` is empty |
| GasLiar | FAIL, 1,775 bps | honest fee only with a 30M gas limit |
| Honeypot | FAIL | the sell after a buy reverts |
| LPTrap | FAIL | liquidity can't be withdrawn |
| PriorityFee | WARN, 10 bps | fee rises with the tip: labelled "may be an MEV tax", not a lie |
| HonestFee | PASS, 0 bps | same fee for quotes and trades under every condition |

**Real hooks, read-only.** We probed 108 live hooks on local forks of Base (36), Unichain (44) and Ethereum (28): 98 PASS, 10 WARN, 0 FAIL, 0 errors. All 21 hooks we expected to pass did. Every WARN is a hook that needs custom `hookData` or an allowlist (6), or is an upgradeable proxy (5). In short: no false positives on the hooks people use today. We found no quote-liar among these 108 hooks, which were picked for liquidity. The reported cases come from a far larger set (0x looked at 84,163 hooks), which is why the product grades every new hook, not a hand-picked list. Only aggregates are published (`GET /v1/stats`); per-hook real-chain results stay private.

## How it works

1. **Find the pool.** Spar finds the hook's most liquid pool from `Initialize` logs and sizes a test swap from the quote, since custom-curve pools report zero liquidity.
2. **Quote.** It calls the chain's real `V4Quoter` the way routers do: gas price 0, quoter as caller, empty origin. ([harness](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/probe/harness/test/SparProbe.t.sol#L219-L231))
3. **Trade.** Same fork state, same amount, executed for real with a realistic gas price and a fresh random trader. ([swap](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/probe/harness/test/SparProbe.t.sol#L312-L329))
4. **Variants.** It changes one signal at a time to find which one the hook reacts to: gas price 0/1 wei, tip ×0/2/5, base fee 0, caller = quoter, origin 0, coinbase, gas limit 30M, six later blocks. "Caller = quoter" places the router's code at the quoter's address on the fork. ([disguise](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/probe/harness/test/SparProbe.t.sol#L164-L174), [full probe](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/probe/harness/test/SparProbe.t.sol#L72-L158))
5. **Round trip and LP exit.** Buy then sell catches honeypots; add then remove catches LP traps.
6. **Static checks.** Proxy slots and verified source (Sourcify).
7. **Grade, sign, post.** Fail above 100 bps, warn at 10–100 ([grading](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/probe/src/grade.ts#L159-L377)). The report's keccak hash goes into an EIP-712 `Verdict`, signed by the attester and relayed to `VerdictRegistry.postSigned` ([signing](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/probe/src/sign.ts#L106-L118), [registry](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/contracts/src/registry/VerdictRegistry.sol#L44-L68)).

Then, at swap time, `GuardedSwap` checks every hop. A hook that can't touch swaps (no swap flags, static fee) needs no verdict. Any other hook needs a PASS (or WARN if the caller allows it), and its current code hash must match the verdict's. Every hop also gets its own min-out. ([needsVerdict](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/contracts/src/guard/GuardedSwap.sol#L162-L164), [hook check](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/contracts/src/guard/GuardedSwap.sol#L189-L204), [per-hop slippage](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/contracts/src/guard/GuardedSwap.sol#L100-L129))

## Who uses it

- **AI trading agents.** An MCP server (`spar_preflight_route`, `spar_check_hook`, `spar_get_verdict`) and a skill in the [uniswap-ai](https://github.com/Uniswap/uniswap-ai) format. The agent preflights every route and executes through `GuardedSwap`, so the refusal holds even if the agent is wrong. ([route preflight](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/agent/lib/tools.ts#L189-L326))
- **Hook developers.** `spar check <hook>` before launch, a public report page and an SVG badge.
- **Routers and wallets.** `POST /v1/preflight` and on-chain `GuardedSwap.preflight`.

## Uniswap pieces used

| | Where |
|---|---|
| v4 `PoolManager`, `unlock`/settle flow | [GuardedSwap.sol](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/contracts/src/guard/GuardedSwap.sol#L55-L96), [SparRouter.sol](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/probe/harness/src/SparRouter.sol#L52-L61) |
| `V4Quoter.quoteExactInputSingle` | [SparProbe.t.sol](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/probe/harness/test/SparProbe.t.sol#L219-L231) |
| Hook permission flags, dynamic fees | [GuardedSwap.sol](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/contracts/src/guard/GuardedSwap.sol#L162-L164), [bait hooks](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/contracts/src/bait/BaitHooks.sol#L23-L32) |
| `msgSender()` for hooks that ask the router | [SparRouter.sol](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/probe/harness/src/SparRouter.sol#L38-L43) |
| Trading API `/quote` with `X-Agent-Info`, per-hop `hooks` | [trading-api.ts](https://github.com/kunal-drall/spar-hooks/blob/1560a4d7bcd91568b5544ec81b26b0deb3a96f19/agent/trader/trading-api.ts#L50-L74) |
| v4-core test utilities (`Deployers`, `PoolSwapTest`) | [Differential.t.sol](contracts/test/Differential.t.sol) |
| uniswap-ai skill format | [agent/skills/hook-vetting/SKILL.md](agent/skills/hook-vetting/SKILL.md) |

## Run it

Needs Foundry and Node 22.

```sh
git clone --recurse-submodules https://github.com/kunal-drall/spar-hooks
cd spar-hooks

# Contracts: bait hooks, VerdictRegistry, GuardedSwap (51 tests)
cd contracts && forge test
script/demo-local.sh up           # anvil fork of Unichain Sepolia on :8545, deploys everything

# Engine: probe all seven baits and post signed verdicts, then serve the API on :8787
cd ../probe && npm install
npx tsx src/cli.ts check --local QuoteLiarHook   # in-memory, no fork, under a second
npx tsx src/cli.ts demo
npx tsx src/cli.ts serve

# Web app on :5173 (npm run build:hosted builds the Vercel demo)
cd ../web && npm install && npm run dev

# Trading-agent demo: naive agent vs Spar agent vs forced liar
cd ../agent && npm install && npm run trader -- --reset
```

Probe a real hook (read-only, on a local fork): `npx tsx src/cli.ts check <hook> --chain base`.

## Layout

| Folder | |
|---|---|
| `contracts/` | Bait hooks, `VerdictRegistry`, `GuardedSwap`, deploy scripts ([README](contracts/README.md)) |
| `probe/` | Foundry probe harness, grading, signing, HTTP API and CLI |
| `web/` | Report pages, live probe view, developer and agent pages |
| `agent/` | MCP server, hook-vetting skill, trading-agent demo, new-hook watcher ([README](agent/README.md)) |
| `specs/` | Report format, API, check bits: the contract between the parts |
| `research/` | Addresses, pool discovery, real-hook targets, Trading API notes |
| `docs/` | [Product thinking](docs/PRODUCT.md), [AI tool use](docs/AI_ATTRIBUTION.md) |

## Limits

- The demo runs on a local fork; contracts are not yet deployed to a public testnet.
- One attester key signs verdicts. Anyone can re-run a probe and compare the `reportHash`, but the registry trusts its attester list.
- A hook can still react to a signal Spar doesn't vary, or behave differently at sizes Spar doesn't try. A PASS means "no difference found", not "safe".
- The code-hash binding catches code changes, not storage changes behind a mutable parameter; upgradeable hooks get a WARN for that reason.

[Feedback for Uniswap](FEEDBACK.md) · [MIT License](LICENSE)
