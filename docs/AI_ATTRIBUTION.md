# AI tool use

ETHGlobal asks teams to say where AI tools were used. Spar was built by the team with Claude Code (model: Claude Opus 5.5), run as one orchestrator plus parallel agent workstreams, each owning one folder.

| Part | How it was made |
|---|---|
| `docs/PRODUCT.md`, `specs/` | Written by the orchestrator agent from the team's research and direction; these spec files are the prompts the other agents built from, committed as required. |
| `contracts/` | Agent-written to the frozen interfaces in `contracts/src/interfaces/`; reviewed by the team. |
| `probe/` | Agent-written engine and harness; reviewed by the team. |
| `web/` | Agent-written UI; reviewed by the team. |
| `agent/` | Agent-written MCP server, skill and demo agent; reviewed by the team. |
| `research/` | Agent-gathered notes with sources. |

Every commit made by an agent carries a `Co-Authored-By: Claude` trailer, so `git log` shows exactly which changes were AI-assisted. This file is updated before submission.
