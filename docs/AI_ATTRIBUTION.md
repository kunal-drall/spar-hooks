# AI tool use

ETHGlobal asks teams to say where AI tools were used. Spar was built during the event (Dec 3–6 2026) by our two-person team working with Claude Code (model: Claude Opus 5.5). Claude ran as one orchestrator plus five parallel agent workstreams: contracts, probe engine, web, agent and research. Each stream owned one folder and built to the specs in `specs/`.

## What the team did

- Chose the problem, the Uniswap track and the product direction (who uses Spar and why), and made the scope calls during the build.
- Set the rules the agents worked under: probe real hooks read-only on local forks, publish only aggregate results, never name a real hook as malicious, keep keys out of the repo.
- Reviewed the agents' output, ran the demos, and approved each deploy.
- Created the accounts and keys (GitHub, Vercel).

## What Claude wrote

| Part | How it was made |
|---|---|
| `specs/` | Written by the orchestrator from the team's direction. These are the prompts and interface contracts the agent streams built from, committed as the rules require. |
| `docs/PRODUCT.md`, `README.md`, this file | Written by the orchestrator; reviewed by the team. |
| `contracts/` | Agent-written to the interfaces in `contracts/src/interfaces/`: bait hooks, `VerdictRegistry`, `GuardedSwap`, deploy scripts and the 51 Foundry tests. |
| `probe/` | Agent-written engine: the Foundry probe harness, grading, EIP-712 signing, HTTP API and CLI. |
| `web/` | Agent-written UI and the static hosted build at spar-hooks.vercel.app. |
| `agent/` | Agent-written MCP server, the hook-vetting skill, the trading-agent demo and the new-hook watcher. |
| `research/` | Agent-gathered notes. Each claim links its source; figures from vendors are labelled as theirs. |
| `FEEDBACK.md` | Drafted by Claude from our build notes; the team edits it into their own words before submitting. |

## Demo video

The video shows the real app and the real demo output. Claude wrote the recording script and the on-screen captions with the team; the screen recording itself is the running app, at normal speed. There is no AI-generated voice.

## How to check

Every commit made with an agent carries a `Co-Authored-By: Claude` trailer, so `git log` shows which changes were AI-assisted.
