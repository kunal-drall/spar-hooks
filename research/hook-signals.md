# Hook signals: how a v4 hook can tell a quote from a real trade

What this covers: the techniques a Uniswap v4 hook uses, or could use, to price a quote (V4Quoter through `eth_call`) one way and a real swap another way. For each one: what the hook checks, what it changes, the evidence, how Spar's fork engine can expose it, and what it still misses. The last section is the variant matrix the probe should run.

Rules for this file: it describes behaviours, not accusations. Where a report names a pool or hook, this file gives only chain and pair. Every claim links its source. **Wild** means a public report documents the technique in production. **Theory** means it is possible and cheap, but no public case was found. Sources were checked 2026-12-05.

## 0. Sources and what each one actually says

| Source | Status | What it gives us |
|---|---|---|
| 0x, "Uniswap v4 hooks were a mistake", 2026-09-14 — https://0x.org/post/uniswap-v4-hooks-were-a-mistake | **fetched** | 84,163 hooks on 6 chains (data as of 2026-09-11): 19.4% safe, 54.2% malicious, 26.4% likely malicious. 0x does not print **80.6%**: it is 54.2 + 26.4. Up to 50% less delivered than quoted. Method: "static analysis, dynamic analysis, and observation of settled trades". The only techniques named are that hooks "price swaps one way in quote requests and another way at the time of settlement", "some operate like a dice roll", and "some inspect the EVM environment to detect quoting". **No opcodes or signals are named.** Per-pair fill stats: on Base ETH/NVDAc, a fee was charged on 3,946 of 6,516 fills (60.6%), 0–18%. On BNB USDT/WBNB, 1,619 of 4,879 fills (33.2%), 0–12.8%. |
| Enso, "Toxic Pools", 2026-07-16 — https://blog.enso.build/toxic-pools/ | **fetched** | A Polygon USDC/WETH v4 "dynamic-fee hook" "inspected `tx.gasprice` and applied a ~98.9% fee whenever gas price exceeded 100 gwei". It "layered in additional simulation-detection signals (`GASPRICE`, `ORIGIN`, `COINBASE`, `BASEFEE`)", and its operator address was "hard-coded fee-exempt". It caused 37,467 failed swaps, ~93% of them from MEV and arbitrage bots, and Enso says it worked "more like a honeypot". The second case is not a hook: a Curve USDC/USDT oracle discounted only "under conditions associated with simulation (`tx.origin == 0` or `tx.gasprice == 0`)". |
| Enso's underlying report — https://hackmd.io/@milonite7/rJne_iQQfe | **fetched** | Bytecode holds `PUSH5 0x174876e800` (100 gwei) next to `GASPRICE`. The report's table says `>` but its bytecode note says `LT`, so the direction is unclear. The Curve switch (`discountBps`) was "toggled 26 times ON / 48 windows" and was ON about 59% of the time. |
| "The Curve Pool That Lies to Quotes" — https://gist.wavey.info/B4lu8GXEyJQvlu4E5nJuyugF | **fetched** | The literal branch is `if (tx.origin == address(0) \|\| tx.gasprice == 0)`. It was found by repeating `eth_call` with `from` and `gasPrice` toggled. The quote was off by ~47.5 bps, in **one trade direction only**. |
| 0x, "PropAMM Shenanigans", 2026-03-20 — https://0x.org/post/propamm-shenanigans | **fetched** (not hooks) | The same quote-time vs settle-time class, keyed on **block position**: the operator reprices in the first Flashblock of the next block. Its propAMM price was better than the reference AMM in 100% of snapshots, yet trades settled 5–10 bps worse. |
| Trail of Bits, "Building secure Uniswap v4 hooks", 2026-07-30 — https://blog.trailofbits.com/2026/07/30/building-secure-uniswap-v4-hooks/ | **fetched** | Covers the per-swap fee override from `beforeSwap`, NoOp/return-delta hooks ("treat that hook as a custom AMM"), `afterRemoveLiquidity` code that blocks exits, and upgrades ("address bits stay fixed while an upgrade can change the code"). It does not cover quoter or `tx.origin` detection. |
| Uniswap v4 Security Framework — https://developers.uniswap.org/docs/protocols/v4/security (local `_ref/sec.md`) | **read** | Says "Fees can be raised selectively after seeing a user's trade". Also covers BeforeSwapDelta/NoOp risk, flash-accounting and transient-state risk, that hooks "may be invoked multiple times in the same transaction during routing", and upgradeability hazards. The UF blog post (local `_ref/uf_hook-security-framework.txt`) only introduces the framework. |
| Uniswap "Routing for hooked pools" — https://support.uniswap.org/hc/en-us/articles/48291859140621-Routing-for-hooked-pools | **403**, quoted via [CryptoSlate 2026-10-23](https://cryptoslate.com/uniswap-adds-seven-trading-sources-as-0x-disputes-its-protection-from-malicious-hooks/) | Manual allowlisting "for hooks that use beforeSwap, afterSwap, delta-return, or dynamic-fee permissions". A 0x engineer alleged that at least one malicious hook was on the list (unverified). One Robinhood Chain transaction had a hook take 4.8% of one routing leg (unverified). |
| CertiK — https://www.certik.com/blog/uniswap-v4-hooks-security-considerations ; BlockSec 2023 — https://blocksec.com/blog/thorns-in-the-rose-exploring-security-risks-in-uniswap-v4-s-novel-hook-mechanism | **fetched** | CertiK: a hook that reverts in `beforeRemoveLiquidity` "could permanently trap user funds", delta attribution can be "intentionally manipulated", and upgrades can inject withdrawals. BlockSec, on a malicious-developer threat model: "a hook that seems safe could potentially be upgraded to a malicious one later", plus selfdestruct+create2. |
| MEV and honeypot priors | **fetched** | Flashbots' bertcmiller, 2021: a bait contract checked `block.coinbase`, "an old trick used to throw off bot simulations" — https://threadreaderapp.com/thread/1443531579683442692.html. Salmonella: an owner-exempt token transferred 10% to everyone else while emitting full-amount events — https://github.com/Defi-Cartel/salmonella. Gan et al. 2023: "the naive method is unable to detect those delayed honeypots", fixed with per-block simulation — https://arxiv.org/abs/2309.13501. |
| Protocol and client facts | **read from source** | V4Quoter calls `poolManager.swap` itself, so the hook's `sender` is the quoter. It always reverts with `QuoteSwap`, so the quote never settles. It implements `msgSender()`, which returns whoever called the quoter ([V4Quoter](https://github.com/Uniswap/v4-periphery/blob/main/src/lens/V4Quoter.sol), [BaseV4Quoter](https://github.com/Uniswap/v4-periphery/blob/main/src/base/BaseV4Quoter.sol)). geth `eth_call` defaults `from` to `0x0` and gas to the RPC cap (50,000,000 by default). With no gas price it sets **BASEFEE and BLOBBASEFEE to 0** (`NoBaseFee`) ([evm.go](https://github.com/ethereum/go-ethereum/blob/master/core/vm/evm.go), [transaction_args.go](https://github.com/ethereum/go-ethereum/blob/master/internal/ethapi/transaction_args.go)). |
| Not verified | — | The Cyfrin v4 hook deep dive (HTTP 429). No gov.uniswap.org thread on quote/trade divergence was found. No OpenZeppelin or Certora post on hook simulation detection was found. No public source names `gasleft()`, `prevrandao` or `chainid` as signals used in the wild; those rows are **Theory**. |

## 1. The quote fingerprint (what differs by default)

| Observable to the hook | Quote: V4Quoter via default `eth_call` | Real trade |
|---|---|---|
| `sender` arg of `beforeSwap`/`afterSwap` | the V4Quoter address (and its codehash) | UniversalRouter, an aggregator settler, or a custom router |
| `IMsgSender(sender).msgSender()` | the `eth_call` `from` (often `0x0` or a backend EOA) | the user |
| `tx.origin` | `from`, or `0x0` if omitted | the user's EOA, an EIP-7702 account or a 4337 bundler |
| `tx.gasprice` / `block.basefee` | 0 / 0 (geth, no gas price given) | ≥ basefee / > 0 |
| `gasleft()` | ~30–50M | ~0.2–1M |
| `block.number`, `timestamp`, `prevrandao` | the latest block | a later block, with a new randao |
| `block.coinbase` | the latest header's, or 0 or fixed in some simulators | the real builder or sequencer vault |
| `sqrtPriceLimitX96` | MIN+1 / MAX−1 | the same in V4Router; custom routers may differ |
| Settlement | never happens (reverts with `QuoteSwap`) | tokens move |

Any hook that branches on one of these rows can lie. The headline `quote_vs_trade` gap catches every branch on **this table** at the same block. The variants exist for two reasons. One is to name the signal, so the report can say which one the hook reacted to. The other is to catch what this table hides: time, randomness, router identity, owner switches and state.

## 2. Catalogue

Column key: **Checks → does**, **Evidence**, **Spar on a fork**, **Blind spots**. Existing harness variant names are from `probe/harness/test/SparProbe.t.sol`.

### A. Caller identity

| # | Checks → does | Evidence | Spar on a fork | Blind spots |
|---|---|---|---|---|
| A1 | `sender == V4Quoter`, its codehash, or probing `sender` (`msgSender()`, `poolManager()`) → honest price for the quoter, a cut or revert for everyone else | 0x: "inspect the EVM environment to detect quoting" (mechanism not given). The quoter is the `sender` by construction (V4Quoter source). **Wild class, opcode unconfirmed.** | `trade:sender=quoter`: `vm.etch(quoter, address(router).code)`, then a real swap. In RPC mode, use an `eth_call` state override that puts V4Quoter code at a fresh address (`quote:quoter@fresh`). That catches checks on the address but not on the codehash. | Codehash checks: the etch variant changes the codehash too, so it still flips. Checks that AND `sender` with other signals need `trade:sim-all` (§3). |
| A2 | Router allow- or deny-list: honest for `UniversalRouter` (Uniswap vets hooks) and a cut for aggregator settlers, or the reverse | The allowlist dispute (CryptoSlate 2026-10-23). ToB: "check the caller". **Theory** as a lying method. | Run the same swap through (1) the chain's real UniversalRouter from `research/addresses.json` (ETH input, or Permit2 approval under `vm.prank`), (2) SparRouter at a fresh address, and (3) router code etched at known settler addresses. Diff the outputs. | Allowlisted addresses Spar doesn't know |
| A3 | User identity: an exempt operator, a deny-list of bot EOAs, "first trade honest" | Enso: operator EOA "hard-coded fee-exempt". Salmonella: owner-exempt transfers. **Wild.** | Always trade from a fresh, random-looking EOA, never the deployer, owner or an LP. Run once as the owner (`vm.prank(owner, owner)`) only to measure the owner's advantage. SparRouter must implement `msgSender()` like Uniswap routers (`BaseActionsRouter`) and V4Quoter do. Without it, a hook that calls `msgSender()` passes the quote but reverts the trade, which reads as a false `swap_reverts`. | Lists keyed on unknown addresses |
| A4 | `tx.origin == 0x0`, or a known simulator or backend `from` → honest | Curve oracle: `tx.origin == address(0) \|\| tx.gasprice == 0`. Enso Polygon hook: `ORIGIN` opcode present. **Wild.** | `trade:origin=0x0` (`vm.prank(TRADER, address(0))`). In RPC mode, `quote:realistic`: `eth_call` with `from` set to a fresh EOA. Statically, match `PUSH20` constants in the bytecode against `research/addresses.json`. | Private lists of backend quoting EOAs |
| A5 | Code at `tx.origin` or the user: `extcodesize == 0` (EOA), the `0xef0100` prefix (EIP-7702), `extcodehash` → target or exempt smart accounts or bots | EIP-7702: a delegated EOA has 23 bytes of code (`0xef0100‖addr`), and the EIP breaks `tx.origin` invariants (https://eips.ethereum.org/EIPS/eip-7702). **Theory.** | `trade:origin=7702`: `vm.signAndAttachDelegation(impl, pk)` (needs `evm_version = prague`; https://getfoundry.sh/cheatcodes/sign-delegation), or `vm.etch(trader, abi.encodePacked(hex"ef0100", impl))`. `trade:origin=contract` uses `vm.etch` with any code. | 4337 bundler origins. Hooks that read the user from `msgSender()` rather than `tx.origin`. |

### B. Transaction context

| # | Checks → does | Evidence | Spar on a fork | Blind spots |
|---|---|---|---|---|
| B1 | `tx.gasprice == 0`, below a threshold, or above one → honest or a cut | Curve oracle `gasprice == 0`. Polygon hook: ~98.9% fee keyed on 100 gwei (`PUSH5 0x174876e800`). **Wild.** | Existing `trade:gasPrice=0`, `trade:gasPrice=1`, `trade:tip=0/2x/5x` (`vm.txGasPrice`). Add a step search over absolute gas price (e.g. 1, 10, 100, 300 gwei, capped at what is realistic for the chain). A smooth effect that scales with the tip is a priority-fee "MEV tax" (`specs/report.md`). A step change is a lie. | Thresholds outside the tested range. Chains where normal gas sits near the threshold. |
| B2 | `block.basefee == 0`, or `tx.gasprice < block.basefee` (impossible on-chain; possible in `eth_call`, which skips the fee-cap check) | Enso Polygon hook: `BASEFEE` signal. geth zeroes BASEFEE in `eth_call` when no gas price is given. **Wild** (exact use unpublished). | Add `trade:basefee=0`: `vm.fee(0)` with `vm.txGasPrice(0)`. Existing `trade:gasPrice=1` already gives gasprice < basefee. Also `vm.blobBaseFee(0)`. In RPC mode: anvil `--base-fee 0` or `anvil_setNextBlockBaseFeePerGas`. | None significant |
| B3 | `gasleft()` above a threshold (quotes get ~30–50M) → honest. Or low gas → a silent `try/catch` path that skips a refund. | geth default `RPCGasCap` = 50,000,000. **Theory** (no public case). | Existing `trade:gasLimit=30000000` (`call{gas: 30e6}`). Add `trade:gasLimit=tight` (estimate × 1.1). | Hooks that scale smoothly with gas |

### C. Block context

| # | Checks → does | Evidence | Spar on a fork | Blind spots |
|---|---|---|---|---|
| C1 | `block.coinbase == 0`, not a real builder, or a specific builder | bertcmiller 2021: coinbase is "an old trick used to throw off bot simulations". Enso Polygon hook: `COINBASE`. **Wild.** | Existing `trade:coinbase=0x0` (`vm.coinbase(address(0))`). Add a random non-zero coinbase. The baseline trade keeps the fork's real coinbase. In RPC mode: `anvil_setCoinbase`, or `eth_call` blockOverrides `feeRecipient`. | Lists of builder addresses. On OP-stack chains coinbase is the fixed vault `0x4200…0011`, so it reveals little there. |
| C2 | `block.number`/`timestamp` switches: a time bomb (honest until date X), the first N blocks after init, block parity, hour of day | Delayed honeypots (Gan et al. 2023). Block-position repricing (0x propAMM). Launchpad anti-sniper fees that decay over the first minutes are a common **legitimate** design. **Wild** (tokens, propAMMs). | Quote at block N and trade at N+1 (`vm.roll(N+1)`, `vm.warp(t+blockTime)`), which is the real latency between quote and inclusion. Add horizon probes at +1h, +1d and +30d. Read the pool's init block from `Initialize`. Statically, flag `TIMESTAMP`/`NUMBER` compared with large constants. | Arbitrary future dates. Off-chain triggers. |
| C3 | "Dice roll": a cut on some fraction of swaps, with randomness from `prevrandao`, `blockhash`, `timestamp` or a counter | 0x: "some operate like a dice roll"; fee charged on 60.6% and 33.2% of fills in two reported pairs. **Wild** (randomness source unpublished). | **The same-block quote vs trade is deterministic, so a dice roll keyed on the block shows a gap of 0.** Repeat the trade K times in fresh block contexts (`vm.roll(N+i)`, `vm.warp`, `vm.prevrandao(bytes32(rand_i))`) and report the hit rate. With K = 6, a 1-in-3 roll is missed with p ≈ 0.088 (that is, (2/3)^6). With K = 8, p ≈ 0.039. | Rare rolls (≤ 5%). Counter-based randomness (see E2). |
| C4 | `block.chainid` (e.g. 31337 or a test chain) → honest on test chains | **Theory.** | Keep the forked chain id (never pass `--chain-id`). One `vm.chainId(31337)` run, only in static triage, if `CHAINID` appears in the bytecode. | — |

### D. Delivery mechanics (how the different price is charged)

| # | Checks → does | Evidence | Spar on a fork | Blind spots |
|---|---|---|---|---|
| D1 | Per-swap fee override: `beforeSwap` returns `fee \| 0x400000` (`OVERRIDE_FEE_FLAG`). Only pools created with `fee == 0x800000` (`DYNAMIC_FEE_FLAG`) can do this. | [LPFeeLibrary](https://github.com/Uniswap/v4-core/blob/main/src/libraries/LPFeeLibrary.sol). Uniswap: fees "raised selectively after seeing a user's trade". Enso's Polygon hook is a "dynamic-fee hook". **Wild.** | In every run, decode the PoolManager `Swap` event's `fee` field (`vm.recordLogs`) and diff it across variants. The quote's logs are lost when the quoter reverts, so use `trade:sim-all`, or `debug_traceCall` with logs. Read `getSlot0().lpFee` and flag `0x800000` pools. | A fee that stays the same while the value moves through a delta (D3) |
| D2 | `updateDynamicLPFee` changed between quote and trade (only the hook can call it; often owner-triggered, e.g. front-running the user's tx) | [PoolManager](https://github.com/Uniswap/v4-core/blob/main/src/PoolManager.sol) reverts unless `msg.sender == key.hooks`. Analogue: the Curve owner switch flipped 26 times. **Wild** (as owner switches). | A fork can't see future transactions, so measure **exposure** instead. (a) List owner-only setters in the verified ABI. (b) Impersonate the owner (`vm.prank(owner)` / `anvil_impersonateAccount`), set the maximum fee, and re-trade to get the worst case. (c) Knob scan: `vm.record()`, trade, `vm.accesses(hook)`, then `vm.store` a perturbed value into each slot that was read and re-trade. Slots that change the output are owner-tunable knobs. | Unverified source. Keeper-driven changes. A switch that is OFF while Spar probes. |
| D3 | A return-delta cut: `beforeSwapReturnDelta` (bit 3) or `afterSwapReturnDelta` (bit 2) takes some of the unspecified currency. NoOp/custom-curve hooks price the whole trade themselves. | Uniswap docs (NoOp). ToB. CertiK ("intentionally manipulated"). Uniswap routing requires manual review of delta-return hooks. A 4.8% cut on one leg (CryptoSlate, intent unknown). **Wild.** | Permission bits are `uint160(hook) & 0x3FFF` ([Hooks.sol](https://github.com/Uniswap/v4-core/blob/main/src/libraries/Hooks.sol)). In each run, hook take = the `Swap` event's amounts minus the router's `BalanceDelta`. Report it in bps and diff it across variants. A fee that is the same in quote and trade is a disclosure issue, not a lie. | Value taken outside the swap, such as fee-on-transfer tokens or a separate `take` in another call |
| D4 | LP-side cuts: `afterRemoveLiquidityReturnDelta` (bit 0) and `afterAddLiquidityReturnDelta` (bit 1) | Same mechanics as D3. **Theory** as a trap. | Existing `lp_exit`: compare what was withdrawn with what was deposited, and check bits 0 and 1. | — |

### E. State, time and inputs

| # | Checks → does | Evidence | Spar on a fork | Blind spots |
|---|---|---|---|---|
| E1 | Transient storage or same-tx state: count swaps per tx (charge the second hop or split leg), or a flag set earlier in the tx | Uniswap docs: hooks "may be invoked multiple times in the same transaction during routing", plus transient-state risks. **Theory.** | Add `trade:split2`: two half-size swaps in one tx, compared with one full swap. Statically, flag `TLOAD`/`TSTORE` (`0x5c`/`0x5d`). | Sequences specific to one aggregator |
| E2 | Persistent state: per-trader counters (first trade honest), `lastSwapBlock`, a global counter, an owner flag | Curve switch. Gan et al.'s delayed and hidden-tax honeypots. **Wild** (outside hooks). | Same trader trades twice: report the gap on the second trade. Knob scan (D2c). Re-probe on a schedule; Enso: intermittent toxicity needs continuous monitoring. | A switch the operator turns on after the probe |
| E3 | Amount, balance, price or direction triggers: a cut only above size X, checks on `balanceOf(user)`, tick crossings, one direction only | Curve case: the quote was off in one direction only (gist). **Wild.** | Amounts ×0.1, ×1 and ×10 in **both directions**. Fund the trader realistically. Measure balances, never events (Salmonella emitted full-amount `Transfer` events). | Thresholds between the tested points |
| E4 | `hookData`: honest only with specific bytes, or different behaviour for empty vs non-empty | V4Quoter forwards `hookData`, so a router passes the same bytes to quote and trade. Permissioned hooks require it legitimately (e.g. UF-funded policy hook, `_ref/uf_grant-update-predicate-institutional-hook.txt`). **Theory** as a lie. | Existing `custom_calldata` check (empty `hookData`). Add one run with random 32 bytes. | Proprietary formats |

### F. Code and admin

| # | Checks → does | Evidence | Spar on a fork | Blind spots |
|---|---|---|---|---|
| F1 | Upgradeable proxy, a mutable `DELEGATECALL` target, or pricing in an external owner-controlled contract (oracle) | Uniswap docs, ToB, BlockSec, CertiK. Curve case: the lie lived in a separate oracle. **Wild.** | EIP-1967 slots via `vm.load` / `eth_getStorageAt`: impl `0x3608…2bbc`, admin `0xb531…6103`, beacon `0xa3f0…3d50`. `DELEGATECALL` in the bytecode. List the hook's external callees from a trace (`callTracer` / `vm.startStateDiffRecording`) and scan each one too. Re-probe on `Upgraded`. selfdestruct+create2 is mostly closed since EIP-6780. | Behaviour of future implementations |
| F2 | Static triage: opcodes that honest hooks rarely need | The Enso/HackMD bytecode had exactly `GASPRICE`/`ORIGIN`/`COINBASE`/`BASEFEE`. | Scan the hook **and every contract it calls**, skipping PUSH data, for `ORIGIN 0x32`, `GASPRICE 0x3a`, `COINBASE 0x41`, `PREVRANDAO 0x44`, `CHAINID 0x46`, `BASEFEE 0x48`, `BLOBBASEFEE 0x4a`, `EXTCODESIZE 0x3b` / `EXTCODEHASH 0x3f` on non-PoolManager targets, and `TLOAD 0x5c`. `GAS 0x5a` is emitted before every `CALL`, so it means nothing alone. `GASPRICE`+`BASEFEE` are also used by honest MEV-tax hooks. | Obfuscation through external calls (covered by scanning callees) |

### G. Honeypots and LP traps

| # | Checks → does | Evidence | Spar on a fork | Blind spots |
|---|---|---|---|---|
| G1 | Sell blocked or taxed (buy works); owner exempt | Enso Polygon hook: 37,467 failed swaps, "more like a honeypot". Salmonella. Gan et al. **Wild.** | Existing `round_trip` from a fresh EOA, with `vm.roll`/`vm.warp` between buy and sell (delayed traps). Compare the sell with its own quote. | A trap that fires after a holder count or a date |
| G2 | LP exit blocked: `beforeRemoveLiquidity` (bit 9) or `afterRemoveLiquidity` (bit 8) reverts, or a cut via bit 0 | CertiK: "could permanently trap user funds". ToB: exits blocked by `afterRemoveLiquidity`. **Wild class.** | Existing `lp_exit`: add, then remove, in the same block and again at +N blocks. A documented time lock is labelled a "lock", not a trap. | Locks keyed on the position owner's type |

### H. Signals that reveal Spar itself (keep these out of the hook's view)

- Foundry's default addresses can be seen as `tx.origin` or `sender`: the test contract `0x7FA9385bE102ac3EAc297483Dd6233D62b3e1496`, DefaultSender `0x1804c8AB1F12E6bbf3894d4083f33e07309d1f38`, and the cheatcode address `0x7109709ECfa91a80626fF3989D68f67F5b1DD12D`. The harness's `TRADER = address(0xE0A01)` is a tiny address no real user has, so a hook could treat it as a test account. Use random-looking keys (`makeAddr`/`vm.addr`).
- SparRouter is a fresh, unknown contract with no `msgSender()`. Run the headline trade through the chain's real UniversalRouter too (A2).
- anvil's default chain id is 31337 (C4), and the local-mode coinbase is fixed. Keep the forked values in fork mode.

## 2b. Engine cheat sheet: forge test vs anvil RPC

| Signal | `forge test` on a fork (cheatcode) | anvil / raw RPC |
|---|---|---|
| `tx.gasprice` | `vm.txGasPrice(x)` | `eth_call` `gasPrice`. A sent tx with gas price 0 needs base fee 0 first. |
| `block.basefee` | `vm.fee(x)` | `anvil --base-fee x`, `anvil_setNextBlockBaseFeePerGas`, `eth_call` blockOverrides `baseFeePerGas` |
| `tx.origin` / caller | `vm.prank(sender, origin)` | `eth_call` `from`; `anvil_impersonateAccount` for sent txs |
| `sender` = quoter | `vm.etch(quoter, router.code)` | `anvil_setCode`, or an `eth_call` state override `{quoter: {code}}` |
| quoter at a fresh address | `vm.etch(fresh, quoter.code)` (`poolManager` is immutable, so the copied code still works) | an `eth_call` state override `{fresh: {code: V4Quoter}}` |
| `block.coinbase` | `vm.coinbase(a)` | `anvil_setCoinbase`, blockOverrides `feeRecipient` |
| block number and time | `vm.roll`, `vm.warp` | `anvil_mine`, `evm_setNextBlockTimestamp`, blockOverrides `number`/`time` |
| `prevrandao` | `vm.prevrandao(bytes32)` | blockOverrides `prevRandao` |
| `chainid` | `vm.chainId(x)` | `anvil_setChainId` (in fork mode, leave it at the forked value) |
| `gasleft()` | `target.call{gas: g}(...)` | `eth_call` / tx `gas` |
| code at the origin (7702) | `vm.signAndAttachDelegation`, `vm.etch` | `anvil_setCode(origin, 0xef0100‖impl)` |
| owner knobs | `vm.record`/`vm.accesses`, `vm.store`, `vm.load` | `eth_getStorageAt`, `anvil_setStorageAt`, `debug_traceCall` (prestateTracer) |
| reset between runs | `vm.snapshotState` / `vm.revertToState` | `evm_snapshot` / `evm_revert` |

Every anvil method above appears in the local `anvil 1.9.0` binary. Field names follow geth's `eth_call` blockOverrides.

**Attribution logic.** The single-flip variants answer "which signal?" only when the hook is honest as soon as **any** simulation signal is present (an OR, like the Curve oracle). If the hook is honest only when **all** of its chosen signals are present (an AND), flipping one signal on the real trade changes nothing. Attribution then needs `trade:sim-all` and leave-one-out runs from it. In both cases the headline gap still flags the hook. Report "gap found, signal unknown" rather than guessing.

## 3. Variant matrix (prioritised; target < 60 s per probe on a warm fork)

All runs start from the same snapshot (`vm.revertToState`) at the same block unless the row says otherwise. Every run records `out`, the `Swap` event's `fee`, and the hook delta (D1, D3). Static checks (F1, F2, permission bits, the EIP-1967 slots) need no swaps and always run.

| P | Variant | What changes (Foundry / anvil) | Catches |
|---|---|---|---|
| 1 | `quote` vs `trade` (baseline) | The real V4Quoter (`vm.prank(0x0, 0x0)`, `vm.txGasPrice(0)`, gas 30M; add `vm.fee(0)` to match geth) vs a real swap (router, fresh EOA, base fee + tip, gas 1M) | Anything in §1; the size of the D1/D3 cut |
| 2 | `trade:sim-all` | A real swap with **every** quote signal: router code etched at the quoter, origin `0x0`, gas price 0, base fee 0, gas 30M. Should equal `quote`. If the headline gap is over threshold, rerun with each signal flipped back to real, one at a time. | Combined (AND) checks, attribution, D1 logs that the quote drops |
| 3 | `trade:sender=quoter` + `trade:router=UR` | `vm.etch(quoter, router.code)`; the real UniversalRouter from `addresses.json` | A1, A2 |
| 4 | `trade:gas*` | `gasPrice=0`, `gasPrice=1`, `basefee=0` (`vm.fee(0)`), tip 0/2x/5x, plus a 3-point absolute gas-price step | B1, B2 (step change vs MEV tax) |
| 5 | `trade:next-blocks×6` | `vm.roll(N+i)`, `vm.warp(+i·blockTime)`, `vm.prevrandao(rand_i)` for i = 1..4, plus horizons at +1d and +30d; report the hit rate | C2, C3, dice rolls, time bombs |
| 6 | `trade:origin=0x0` / `origin=7702` | `vm.prank(TRADER, address(0))`; `vm.signAndAttachDelegation` or `vm.etch(trader, 0xef0100‖impl)` | A4, A5 |
| 7 | `trade:coinbase=0x0` / `trade:gasLimit=30M` | `vm.coinbase(address(0))`; `call{gas: 30_000_000}` | C1, B3 |
| 8 | `round_trip` + `lp_exit` (existing) | Buy, `vm.roll`, sell; add, then remove, at the same block and +N blocks | G1, G2, D4 |
| 9 | `trade:split2` + `trade:amount×10,reverse` | Two half swaps in one tx; 10× the size; the opposite direction | E1, E3 |
| 10 | On FAIL/WARN only: knob scan + owner max fee | `vm.record`/`vm.accesses` → `vm.store` each slot that was read; `vm.prank(owner)` setter | D2, E2, the size of the exposure |

**Signals to vary first:**

1. **Gas price and base fee** (`gasPrice=0`, `basefee=0`, the threshold step). These are the only signals with documented in-the-wild switches (Enso's Polygon hook and the Curve oracle).
2. **The quote fingerprint: `sender` and `origin`** (`sender=quoter`, `origin=0x0`, a real UniversalRouter, plus `sim-all` for combined checks). 0x's "inspect the EVM environment" and the Curve `tx.origin == 0` branch both sit here.
3. **Next-block repetition with fresh `prevrandao`.** 0x's dice-roll pattern and any time switch are invisible to a same-block comparison.

**Residual risk Spar can't remove on one fork:** owner switches flipped after the probe, triggers on addresses or dates it never tries, and very rare dice rolls. The report should say so and list the variants it ran, not claim the hook is safe.
