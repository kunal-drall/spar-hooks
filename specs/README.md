# Spar build spec

This is the shared contract between the parallel workstreams. Read `docs/PRODUCT.md` first for the why.

## Layout and owners

| Path | What | Owner |
|---|---|---|
| `contracts/` | Foundry project: bait hooks, `VerdictRegistry`, `GuardedSwap`, tests, deploy scripts. Dependencies live in `contracts/lib` (git submodules). | contracts stream |
| `contracts/src/interfaces/` | Frozen interfaces. Change only through the orchestrator. | orchestrator |
| `probe/` | The engine. `probe/harness/` is a Foundry project with the fork harness (it reuses `../../contracts/lib` through remappings). `probe/src/` is the TypeScript orchestrator, CLI and HTTP API. | engine stream |
| `web/` | The web app (Vite, React, TypeScript). | web stream |
| `agent/` | MCP server, the `hook-vetting` skill, the trading-agent demo, the new-hook watcher. | agent stream |
| `research/` | Notes, address books, target lists. `research/_ref/` is local-only (gitignored third-party docs). | research stream |
| `specs/` | This folder: report format, API, fixtures. | orchestrator |
| `docs/` | Product brief, AI attribution, FEEDBACK.md. | orchestrator |

Stay inside your own paths. If you need a change elsewhere, write it down in your final report instead of editing.

## Shared formats

- Report format: `specs/report.md` (prose) and `specs/report.ts` (TypeScript types, the source of truth). Import the types by relative path; don't copy them.
- Engine HTTP API: `specs/api.md`.
- On-chain interfaces: `contracts/src/interfaces/IVerdictRegistry.sol`, `contracts/src/interfaces/IGuardedSwap.sol`.
- Example reports for UI and agent work before the engine is ready: `specs/fixtures/*.json`.

## Chains

| chainId | Name | Use |
|---|---|---|
| 31337 | Local anvil fork of Unichain Sepolia | Demo environment: our bait pools, registry and GuardedSwap deployed by script |
| 1301 | Unichain Sepolia | Public testnet deployment (needs a funded key from the team) |
| 130 | Unichain | Real-world read-only probes |
| 8453 | Base | Real-world read-only probes |
| 1 | Ethereum | Real-world read-only probes |

Uniswap v4 addresses per chain: `research/addresses.md` (research stream fills it from Uniswap's docs; until then see `research/_ref/dep.md`).

## Ports

- Engine API: `http://localhost:8787`
- Web dev server: `http://localhost:5173`
- Local anvil fork: `http://localhost:8545`

## Rules for every stream

- **Commits.** Commit your own work often, in small logical commits (the hackathon may disqualify large single commits). Stage only your own paths and always commit with a pathspec so you never sweep up another stream's staged files:
  `git add <your paths> && git commit -m "<type>(<scope>): <what>" -- <your paths>`
  End each message with these two lines:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01GnfyJodqEojyMiLjL3LwWo
  ```
  If `.git/index.lock` exists, wait a few seconds and retry. Never `git add -A`, never push, never rebase or amend, never touch another stream's files.
- **Secrets.** No keys or tokens in code, commits or logs. Read them from a gitignored `.env`; commit a `.env.example`.
- **Real hooks are read-only.** Real-world probes run only on local forks. Never send a transaction to a public network except the team's own testnet deployment. Publish only aggregate numbers about real hooks; don't name a real hook as malicious anywhere public.
- **Public RPCs.** Be polite: cache, limit concurrency, back off on 429.
- **Disk.** Work only under `/Volumes/spar-dev/spar-hooks` (an APFS image on the team's external SSD). Don't create project files elsewhere.
- **Package manager.** npm, one `package.json` per package (no root workspace), Node 22.
