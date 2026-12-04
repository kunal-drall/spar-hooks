# Spar for agents

AI trading agents trust quotes, set min-out from them, and nobody watches each trade. This folder puts Spar in their path:

| Path | What |
| --- | --- |
| `mcp/server.ts` | MCP server (stdio): `spar_preflight_route`, `spar_check_hook`, `spar_get_verdict` |
| `skills/hook-vetting/SKILL.md` | Skill in [Uniswap/uniswap-ai](https://github.com/Uniswap/uniswap-ai) format: when a hook needs a check, how to read a verdict, hard rules, executing through GuardedSwap |
| `trader/` | Trading-agent demo: a naive agent loses ~18% to a quote-lying hook; the Spar agent refuses it and fills through GuardedSwap; GuardedSwap refuses the liar on-chain. `--llm` lets Claude make the decisions |
| `mock-engine/` | Engine API (`specs/api.md`) served from `specs/fixtures`, for tests and offline demos |
| `devnet/` | Self-contained test chain (anvil :8547) with v4, the bait hooks, VerdictRegistry and GuardedSwap |
| `watcher/` | Watches PoolManager `Initialize` events and probes each new swap-touching hook |
| `lib/` | Engine client, hook flags, on-chain checks, the shared tool logic |

```sh
cd agent && npm install
```

## MCP server

Add it to Claude Code:

```sh
claude mcp add spar -e SPAR_ENGINE_URL=http://localhost:8787 -- npx tsx "$(pwd)/mcp/server.ts"
```

Or in any MCP client config:

```json
{
  "mcpServers": {
    "spar": {
      "command": "npx",
      "args": ["tsx", "/path/to/spar-hooks/agent/mcp/server.ts"],
      "env": { "SPAR_ENGINE_URL": "http://localhost:8787" }
    }
  }
}
```

| Tool | Input | Returns |
| --- | --- | --- |
| `spar_preflight_route` | `chainId`, `hops[]` of `{ poolKey, zeroForOne }`, `allowWarn?`, `probeMissing?` | `decision` (`ROUTE_OK` / `ASK_USER` / `REFUSE`) and, per hop, `needsVerdict`, `grade`, `guardedSwapWouldRefuse`, `refusal` (`HookNotCleared` / `HookCodeChanged`), `reason`. Probes hooks Spar hasn't seen. On the local fork it also asks GuardedSwap and the VerdictRegistry directly |
| `spar_check_hook` | `chainId`, `hook`, `poolId?` | Runs a probe and waits: `grade`, `summary`, `maxGapBps`, `exposingVariant` (e.g. `trade:gasPrice=0`), `findings`, `reportUrl` |
| `spar_get_verdict` | `chainId`, `hook` | On-chain verdict (`cleared`, `codehashMatches`) plus the latest report, without probing |

The tool descriptions tell the model to call `spar_preflight_route` before any v4 swap. The server also exposes the skill as the resource `spar://skills/hook-vetting`. If the engine is unreachable the tools fail closed (treat swap-touching hooks as unverified).

Env: `SPAR_ENGINE_URL` (default `:8787`), `SPAR_RPC_URL` (local fork, default `:8545`), `SPAR_GUARDED_SWAP` (default from `contracts/deployments/31337.json`), `SPAR_ONCHAIN=0` to skip the on-chain check, `SPAR_WEB_URL` for report links.

## Skill

`skills/hook-vetting/SKILL.md` follows uniswap-ai's layout (frontmatter with `name`, trigger-rich `description`, `allowed-tools`, `model`, `license`, `metadata`), so it can go upstream as `packages/plugins/<plugin>/skills/hook-vetting/`. In Claude Code, copy or symlink it into `.claude/skills/hook-vetting/`.

## Trading-agent demo

On the team demo fork (`contracts/script/demo-local.sh up`, anvil :8545):

```sh
npm run trader                 # deterministic
npm run trader -- --reset      # repeatable takes: posts any missing verdicts first, then snapshot, run, revert
npm run trader -- --llm        # Claude (claude-opus-5-5) decides; needs ANTHROPIC_API_KEY in agent/.env
DEMO_PAUSE_MS=1200 npm run trader   # pauses between sections for recording
```

It uses the engine on `:8787` when it is up, else a mock engine on `:8788` (started in-process if needed) that serves the fixtures and posts verdicts to the local registry like the real engine. Two unlocked anvil accounts play the naive agent (#3) and the Spar agent (#2); #0 is the demo deployer (the honeypot and LP trap let it through) and #1 the attester.

Without the team fork, use the agent devnet:

```sh
anvil --port 8547 --silent &
(cd devnet && forge build)
npx tsx devnet/setup.ts
SPAR_DEPLOYMENTS=devnet/deployments/31337.json npm run trader
```

The trader only sends transactions to a local RPC (`127.0.0.1`/`localhost`); it refuses anything else.

## Watcher

```sh
npm run watcher                                   # local demo fork, from the deployment block
npm run watcher -- --chain 130 --once             # Unichain, read-only: recent pools, then exit
npm run watcher -- --chain 8453 --lookback 5000   # Base, read-only
```

## Tests

```sh
npm test         # MCP server over stdio against the mock engine
npm run typecheck
```
