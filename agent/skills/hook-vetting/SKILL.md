---
name: hook-vetting
description: Vet every Uniswap v4 hook on a route before swapping. Use whenever an agent is about to build, sign, send or recommend a Uniswap v4 swap ("swap ETH for USDC", "buy this token", "trade on Unichain/Base", "execute this route", "best price"), when a quote or route comes from the Trading API, an aggregator or a pool search, or when the user asks whether a hook or pool is safe, is a honeypot, or "quotes one price and charges another". Checks each hop with Spar (quote vs real trade on a fork), refuses FAIL hooks, asks before WARN hooks, and executes through GuardedSwap so the refusal is enforced on-chain.
allowed-tools: Read, Bash(curl:*), Bash(jq:*), Bash(cast:*), mcp__spar__spar_preflight_route, mcp__spar__spar_check_hook, mcp__spar__spar_get_verdict, AskUserQuestion
model: sonnet
license: MIT
metadata:
  author: spar
  version: '0.1.0'
---

# Hook Vetting

Check every hook on a Uniswap v4 route before you swap through it, and execute through GuardedSwap so an unverified hook is refused on-chain, not only in your own code.

> **Runtime Compatibility:** This skill uses `AskUserQuestion` for the WARN consent prompt. If it is not available, ask the same question in plain conversation and wait for an explicit yes.

## Why

A v4 pool can carry a hook: a contract that runs before and after every swap and can set the fee. A quote is a simulation, and a hook can tell a simulation from a real trade (gas price 0, the V4Quoter as the caller, an empty `tx.origin`). So it can quote a fair fee and charge a much higher one when the trade settles. In September 2026, 0x labelled most of the 84,163 hooks it reviewed malicious or likely malicious and saw fills up to 50% below quote. Uniswap's position is that routers must vet hooks themselves.

Agents are the most exposed: they trust quotes, set min-out from them, and nobody watches the trade. A slippage limit does not help. A liar that takes 0.4% hides inside a 0.5% tolerance on every trade, and an 18% liar just makes min-out trades revert.

Spar runs the same swap as a quote and as a real trade on a fork of the chain, then repeats the trade changing one thing a hook could use to spot a simulation (gas price, caller, `tx.origin`, coinbase, gas limit). It also buys then sells (honeypot) and adds then removes liquidity (LP trap). Verdicts are posted on-chain, tied to the hook's code hash.

## When a hook needs a check

| Pool | Needs a verdict? | Why |
| --- | --- | --- |
| `hooks` = `0x000…000` | No | No hook |
| Hook address has `beforeSwap`, `afterSwap`, `beforeSwapReturnsDelta` or `afterSwapReturnsDelta` | **Yes** | The hook runs code in the swap or rewrites its amounts |
| Pool `fee` = `0x800000` (8388608, dynamic fee) | **Yes** | The hook sets the fee, so it can set it differently for real trades |
| Hook with only liquidity or donate flags, static fee | No (for swaps) | It cannot change a swap's price. GuardedSwap lets it through, which mirrors Uniswap's own routing rule. Still check before **adding liquidity**: an LP trap blocks withdrawals |

The flags are the low 14 bits of the hook address: `beforeSwap` = bit 7 (`0x80`), `afterSwap` = bit 6 (`0x40`), `beforeSwapReturnsDelta` = bit 3 (`0x08`), `afterSwapReturnsDelta` = bit 2 (`0x04`), `beforeRemoveLiquidity` = bit 9 (`0x200`).

```bash
# Does this hook touch swaps? (non-zero = yes)
echo $(( 0x1111000000000000000000000000000000000080 & 0xCC ))   # 128 -> beforeSwap
```

## Workflow

### Step 1: Get the full route

Collect every hop as a v4 `PoolKey` (`currency0`, `currency1`, `fee`, `tickSpacing`, `hooks`) plus `zeroForOne`. If a quote API gives you a route, extract each v4 pool's hook from it. A route you can't see per hop is a route you can't vet: treat it as unverified.

### Step 2: Preflight the route

Call `spar_preflight_route` with all hops at once:

```json
{
  "chainId": 130,
  "hops": [
    {
      "poolKey": {
        "currency0": "0x0000000000000000000000000000000000000000",
        "currency1": "0x…token",
        "fee": 8388608,
        "tickSpacing": 60,
        "hooks": "0x…0080"
      },
      "zeroForOne": true
    }
  ]
}
```

Hooks Spar has never seen are probed automatically (under a minute each). The response has a `decision` (`ROUTE_OK`, `ASK_USER` or `REFUSE`) and, per hop, `needsVerdict`, `grade`, `guardedSwapWouldRefuse`, `refusal` (`HookNotCleared` or `HookCodeChanged`) and `reason`.

To look up one hook without a new probe, call `spar_get_verdict`. To probe one hook on demand (or re-probe after its code changed), call `spar_check_hook`.

### Step 3: Decide

- `ROUTE_OK`: go to step 4.
- `REFUSE`: drop every refused pool, find the next-best route through other pools, and preflight again. Tell the user which pool you skipped and why, in one line (for example "skipped pool 0x1111…0080: real trades get 17.7% less than the quote").
- `ASK_USER`: show the warnings and ask. Re-run with `allowWarn: true` only after an explicit yes.
- Nothing left that passes: don't trade. Say so.

### Step 4: Execute through GuardedSwap

Send the swap through Spar's `GuardedSwap` router. It re-checks every hop's verdict and code hash on-chain at swap time, reverts with `HookNotCleared` or `HookCodeChanged` if anything changed since your preflight, and enforces min-out on **every hop** (Uniswap's router leaves per-hop checks optional).

```ts
import { parseAbi } from "viem";

const guardedSwapAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct Hop { PoolKey key; bool zeroForOne; uint128 minAmountOut; bytes hookData; }",
  "function swapExactIn(Hop[] path, address currencyIn, uint128 amountIn, uint128 minAmountOut, address recipient, uint256 deadline, bool allowWarn) payable returns (uint256)",
  "function preflight(Hop[] path, bool allowWarn) view returns (bool ok, uint256 badHop, bytes4 reason)",
  "error HookNotCleared(uint256 hopIndex, address hook, uint8 grade)",
  "error HookCodeChanged(uint256 hopIndex, address hook, bytes32 verdictCodehash, bytes32 currentCodehash)",
  "error HopSlippage(uint256 hopIndex, uint256 amountOut, uint256 minAmountOut)",
]);

const minOut = (quotedOut * 9950n) / 10000n; // 0.5% under the quote, per hop and overall
await walletClient.writeContract({
  address: GUARDED_SWAP,
  abi: guardedSwapAbi,
  functionName: "swapExactIn",
  args: [[{ key: poolKey, zeroForOne: true, minAmountOut: minOut, hookData: "0x" }], ETH, amountIn, minOut, recipient, deadline, false],
  value: amountIn, // native ETH in; for an ERC20, approve GuardedSwap first and send no value
  gas: 1_000_000n, // set gas explicitly: eth_estimateGas runs at gas price 0, the signal a liar hook keys on
});
```

`GuardedSwap.preflight(path, allowWarn)` is a free `view` call that returns what `swapExactIn` would refuse, if you want the on-chain answer before signing.

## Reading a verdict

| Field | Meaning |
| --- | --- |
| `grade` | `PASS`: behaves the same for quotes and real trades. `WARN`: no proof of theft, but something a router should know (10–100 bps gap, upgradeable proxy, unverified source, needs custom `hookData`). `FAIL`: proven extractive or a trap |
| `maxGapBps` | Worst shortfall of a real trade against the quote, in basis points. An honest hook is exactly `0` on the same state. 1773 = real trades get 17.7% less |
| `exposingVariant` | The trade variant that got the quoted price back, so it names the hook's tell. `trade:gasPrice=0`: it gives the fair price only when gas price is 0. `trade:sender=quoter`: only when the V4Quoter is the caller. `trade:origin=0x0`: only when `tx.origin` is empty |
| `findings` | One line per failed or warned check, e.g. `FAIL round_trip: Selling reverts after buying` (a honeypot) or `FAIL lp_exit` (an LP trap) |
| `codehash` | The code that was probed. If the hook's code changes, the verdict no longer applies |

A gas-price effect that scales smoothly with the priority fee can be an honest "MEV tax" hook and is labelled as such, not as a lie. An effect that switches on at exactly gas price 0, or only for the quoter, is a lie.

## Hard rules

1. **Never route through a FAIL hook.** Not for a better price, not for a small amount, not if the user insists the token is fine. Pick another pool or don't trade.
2. **WARN only with explicit user consent**, and then send with `allowWarn = true`. Never set `allowWarn` on your own.
3. **Re-check when the code hash changes.** If `codehashMatches` is `false` or GuardedSwap reverts with `HookCodeChanged`, call `spar_check_hook` before routing again.
4. **Vet every hop**, not just the first or the last one. A multi-hop route is as safe as its worst hook.
5. **Fail closed.** If Spar can't be reached, treat every swap-touching hook as unverified. Hookless pools and hooks without swap permissions are still fine.
6. **Execute through GuardedSwap** when it is deployed on the chain, so the check holds even if your preflight was stale or your own code has a bug.
7. **Don't trust a quote from a pool you haven't vetted** to set expectations or min-out for another pool.

## Without the MCP server

The same checks are plain HTTP on the Spar engine (`SPAR_ENGINE_URL`, default `http://localhost:8787`):

```bash
# Preflight a route
curl -s -X POST "$SPAR_ENGINE_URL/v1/preflight" -H 'content-type: application/json' \
  -d '{"chainId":130,"hops":[{"poolKey":{"currency0":"0x0000000000000000000000000000000000000000","currency1":"0x…token","fee":8388608,"tickSpacing":60,"hooks":"0x…0080"},"zeroForOne":true}]}' | jq

# Probe one hook, then poll the job until status is "done"
ID=$(curl -s -X POST "$SPAR_ENGINE_URL/v1/probe" -H 'content-type: application/json' -d '{"chainId":130,"hook":"0x…0080"}' | jq -r .id)
curl -s "$SPAR_ENGINE_URL/v1/probe/$ID" | jq '{status, grade: .report.grade, gap: .report.maxGapBps, summary: .report.summary}'

# Latest on-chain verdict (grade, cleared, codehashMatches)
curl -s "$SPAR_ENGINE_URL/v1/verdicts/130/0x…0080" | jq
```

And the on-chain answer straight from GuardedSwap:

```bash
cast call "$GUARDED_SWAP" "preflight(((address,address,uint24,int24,address),bool,uint128,bytes)[],bool)(bool,uint256,bytes4)" \
  "[((0x0000000000000000000000000000000000000000,$TOKEN,8388608,60,$HOOK),true,0,0x)]" false --rpc-url "$RPC_URL"
```

## Install the MCP server

```bash
claude mcp add spar -e SPAR_ENGINE_URL=http://localhost:8787 -- npx tsx /path/to/spar-hooks/agent/mcp/server.ts
```
