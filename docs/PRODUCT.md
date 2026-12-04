# Spar: who actually uses it

Written Dec 5 2026, before the build. This is the product thinking the build follows.

## The problem in one paragraph

On Uniswap v4 a pool can carry a hook: a contract that runs before and after every swap and can set the fee. A quote is a simulation of a swap. A hook can tell a simulation from a real trade (gas price 0, the V4Quoter as the caller, an empty `tx.origin`) and charge a fair fee in the quote and a much higher one in the trade. In September 2026, 0x reported that it labelled 80.6% of 84,163 hooks malicious or likely malicious, and found trades that got up to 50% less than quoted. Uniswap's position is that routers must vet hooks themselves. Uniswap's own router only routes hooks that touch swaps after a manual review, and its hook list (Uniswap/hooklist) checks source code, not behaviour.

On Dec 4 we tested the core idea: same pool, same block, one quote and one real trade. A bait hook showed a 1,773 bps gap, and an honest hook showed 0 (`contracts/test/Differential.t.sol`).

## Who loses today, and who would actually use a fix

| User | What they need done | Evidence of the pain | What they would use | How often | Would they really? |
|---|---|---|---|---|---|
| **AI trading agents and the people who build them** | Trade without being cheated by a hook | Agents trust quotes and set min-out from them. A liar hook either takes a cut inside the slippage allowance or makes trades fail. 0x saw fills up to 50% below quote. | A `hook-vetting` skill or MCP tool that checks every hop before signing; `GuardedSwap`, which refuses unchecked hooks on-chain | Every trade, automatically | **Yes.** No human is looking, so the check has to be in the agent's path. This is the event's theme. |
| **Hook developers** | Get their hook routed (volume, plus the UF's $9M Hooks Routing Rebate) | Uniswap's router skips swap-touching hooks until they are reviewed by hand. 0x's classifier flags most hooks, so honest hooks get caught with bad ones. Uniswap/hooklist has merged 5,394 hook PRs and closed 85 (Dec 5): it records hooks, it doesn't test what they do. | `spar check <hook>` (CLI and web), a public report, a badge, and a behaviour block to attach to their hooklist entry | Each deploy or upgrade | **Yes, if routers and reviewers read the reports.** We seed that by publishing verdicts and offering the hooklist schema change upstream. |
| **Routers, aggregators, wallets** | Vet tens of thousands of hooks automatically | 0x built a private classifier; Uniswap Labs allowlists by hand; most smaller routers do neither | An API plus the on-chain verdict registry | Every new hook and pool | **Yes, and they pay.** This is the business behind Sparforge. Shown as the API in the hackathon. |
| **Liquidity providers** | Know they can withdraw before depositing into a hooked pool | Hooks can block removing liquidity | The LP-exit check on the report page | Occasionally | Sometimes. A secondary surface. |
| **Retail swappers** | Not get cheated | Same as agents | Nothing directly. They are protected when their wallet or router uses Spar. | | **No.** People won't visit a checker before each swap, so we don't build a retail swap UI. |

## The product: one engine, three ways in

1. **Engine.** Forks the chain at the latest block. Runs the same swap as a quote and as a real trade, and varies what a hook can see (gas price, caller, `tx.origin`, coinbase, gas limit). Also runs a buy-then-sell round trip (honeypot) and an add-then-remove liquidity test (LP trap). Checks proxy and verified-source status against Uniswap's routing criteria. Produces a signed report and an on-chain verdict tied to the hook's code hash.
2. **For agents:** the `hook-vetting` skill and MCP tool, plus `GuardedSwap`. GuardedSwap reverts if any hop's hook has no passing verdict or its code changed since the verdict, and it enforces min-out on every hop (in Uniswap's own router, per-hop checks are optional).
3. **For hook developers:** `spar check` from the CLI or the web, a shareable report page, a badge, and a ready-to-paste behaviour block for Uniswap/hooklist.
4. **For everyone:** the web app. Paste a hook address, watch the probe run, read the evidence.

Hooks with no swap permissions (no beforeSwap, afterSwap, return-delta or dynamic-fee flags) cannot change a swap's price, so GuardedSwap lets them through without a verdict. This mirrors Uniswap's own routing rule.

## Why this and not a scanner

Colosseum's data shows scanners and dashboards rarely win prizes. Sudont won Frontier by blocking bad trades at execution time. Spar does both halves: it finds the lie (the engine) and it stops the trade (GuardedSwap, plus the agent skill).

## What we will not build

A browser extension, a retail swap UI, a token, transactions on mainnet, or public naming of real hooks before telling their owners. Probes of real hooks are read-only fork simulations; we publish only aggregate numbers.

## Priorities

**P0: must ship for the demo**
- Engine: quote versus trade with environment variants, on a fork, as a JSON report with a grade (`probe/`)
- Bait hooks (3 lying signals, honeypot, LP trap) plus honest controls (`contracts/src/bait`)
- `VerdictRegistry` and `GuardedSwap` with tests (`contracts/src/registry`, `contracts/src/guard`)
- Web app: check page, live report page, landing page (`web/`)
- README, FEEDBACK.md, AI attribution, demo script

**P1: makes it win**
- Agent surface: MCP server, `hook-vetting` skill, a trading-agent demo that refuses a bad route (`agent/`)
- Real-world run on Base and Unichain hooks (aggregate numbers only)
- Deploy to Unichain Sepolia: bait pools, registry, GuardedSwap (needs a funded testnet key)
- Developer CLI output: badge and hooklist behaviour block

**P2: if time allows**
- A watcher that probes new hooks as pools are created
- Uniswap Trading API with `X-Agent-Info` in the trading agent (needs the team's API key)
- A hooklist PR adding an optional behaviour block (the team opens it)

## Demo success criteria

- Catches all 3 kinds of bait (quote liar, honeypot, LP trap) with clear evidence
- No false positives on the honest controls or on a sample of real routed hooks
- A probe finishes in under 60 seconds
- The agent refuses the bad route and fills through the honest pool, and the refusal happens on-chain in GuardedSwap, not only in the agent's code
