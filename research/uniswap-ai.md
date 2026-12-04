# Fitting upstream: Uniswap/uniswap-ai skills and Uniswap/hooklist schema

Checked 2026-12-05 from the default branches (uniswap-ai pushed 2026-12-01, hooklist pushed 2026-12-03) with `gh api` and raw files.

## 1. How github.com/Uniswap/uniswap-ai structures skills

Repo: https://github.com/Uniswap/uniswap-ai (MIT, Nx + Bun monorepo, "AI tools for building on Uniswap — skills, plugins, and agents for any coding agent").

### Layout

```
.claude-plugin/marketplace.json          # lists every plugin: {name, source: "./packages/plugins/<p>", description}
packages/plugins/<plugin>/
  .claude-plugin/plugin.json             # name, version, description, author, homepage, keywords, license, skills: ["./skills/<s>", ...]
  package.json                           # "@uniswap/<plugin>", private, same version as plugin.json, files: [".claude-plugin","skills","README.md"]
  project.json                           # Nx project, tags ["type:plugin","scope:uniswap"], targets lint-markdown + validate
  README.md, CLAUDE.md (+ AGENTS.md symlink)
  skills/<skill-name>/SKILL.md
  skills/<skill-name>/references/*.md    # optional supporting docs the skill links to
  agents/*.md                            # optional subagent definitions (e.g. uniswap-trading/agents/swap-integration-expert.md)
evals/suites/<skill-name>/               # promptfoo suite, required for every new skill
  promptfoo.yaml, prompt-wrapper.txt, project.json, cases/*.md, rubrics/*.txt
docs/skills/<skill-name>.md              # VitePress page, required; also add a row to docs/skills/index.md
```

Current plugins (marketplace.json): `uniswap-hooks` (skills `v4-security-foundations`, `v4-hook-generator`), `uniswap-cca`, `uniswap-viem`, `uniswap-trading` (skills `swap-integration`, `lp-integration`, `v4-sdk-integration`, `pay-with-any-token`, `pay-with-app`), `uniswap-driver` (`swap-planner`, `liquidity-planner`), `uniswap-trading-tools` (`dca-bot`, `index-bot`, `copy-trade`), `uniswap-permissioned-pools`.
Sources: https://github.com/Uniswap/uniswap-ai/blob/main/.claude-plugin/marketplace.json, https://github.com/Uniswap/uniswap-ai/blob/main/packages/plugins/uniswap-hooks/.claude-plugin/plugin.json

### SKILL.md frontmatter (real example)

From `packages/plugins/uniswap-hooks/skills/v4-security-foundations/SKILL.md`:

```yaml
---
name: v4-security-foundations
description: Security-first Uniswap v4 hook development. Use when user mentions "v4 hooks", "hook security", "PoolManager", "beforeSwap", "afterSwap", or asks about V4 hook best practices, vulnerabilities, or audit requirements.
allowed-tools: Read, Glob, Grep, WebFetch, Task(subagent_type:Explore)
model: opus
license: MIT
metadata:
  author: uniswap
  version: '1.1.0'
---
```

CI (`.github/actions/validate-skills/action.yml`) enforces:
- `name`, `description`, `license`, `metadata.author` present.
- `name` equals the skill directory name.
- Every `skills` entry in plugin.json has a directory, and every directory has a `SKILL.md` (undeclared directories only warn).
- Any `prerequisites:` listed in frontmatter must name an existing skill in some plugin.

Plugin CI (`scripts/validate-plugin.cjs`): required files `.claude-plugin/plugin.json`, `package.json`, `project.json`, `README.md`; plugin.json needs `name`, `version`, `description`; plugin.json and package.json versions must match (plugin.json is authoritative). Adding a skill is a **minor** version bump of the plugin.

Eval coverage (`.github/actions/check-eval-coverage`): a changed skill must have `evals/suites/<skill>/promptfoo.yaml`. Suites use promptfoo with `llm-rubric` plus `contains`/`contains-any` assertions; the PR needs a pass rate of at least 85%. Pitfalls in their CLAUDE.md: never put `---` on its own line in `.txt` prompt files, and wrap `{%` content in `{% raw %}`.

House rules (`CLAUDE.md`, `.claude/rules/agent-agnostic.md`, `docs/contributing/index.md`):
- Skills must work for any coding agent: plain markdown, standard YAML frontmatter, self-contained, no Claude-only features without alternatives.
- Conventional commits with plugin scopes (`feat(hooks): ...`); PR titles follow the same format. Branch `feature/<name>`.
- Update docs: `docs/skills/<skill>.md`, `docs/skills/index.md`, the plugin README and CLAUDE.md.
- Merging to main publishes to skills.sh (`npx skills add Uniswap/uniswap-ai`); there is no separate release step.
- Run `bunx markdownlint-cli2 --fix "**/*.md"`; Vale 3.14.2 lints docs.

### What this means for our `hook-vetting` skill

Build `agent/skills/hook-vetting/` so it can be copied upstream unchanged as `packages/plugins/uniswap-hooks/skills/hook-vetting/` (or `uniswap-trading`, since it guards swaps; `uniswap-hooks` is the closer fit next to `v4-security-foundations`):

- Directory and frontmatter `name` both `hook-vetting`. Include `description` with trigger phrases ("vet hook", "is this hook safe", "check pool hooks before swap", "quote vs execution", "honeypot hook"), `license: MIT`, `metadata.author` (ours), `metadata.version: '0.1.0'`. Keep `allowed-tools` generic (Read, WebFetch, Bash for `spar check`/curl); upstream skills set `model:` but it isn't required.
- Optionally declare `prerequisites: [v4-security-foundations]`. CI checks that it exists, and it does.
- Body: when to use it; the procedure (take the route's hops, collect each hop's `hooks`, skip zero-address and no-swap-flag hooks, call the Spar API or MCP tool, block when the verdict is missing, FAIL or the code hash changed); how to read a report; what it can't catch. Put long material in `references/` (report format, flag decoding table, signal catalogue from `research/hook-signals.md`).
- Ship a minimal eval suite next to it in our repo (`agent/evals/hook-vetting/promptfoo.yaml`, 3 cases: liar hook, honest hook, hookless pool; rubric files) so an upstream PR only moves files.
- Upstream PR checklist: skill dir + plugin.json `skills` entry + plugin version bump in both plugin.json and package.json + `evals/suites/hook-vetting/` with `project.json` (`implicitDependencies` on the plugin and `evals`, tag `type:eval-suite`) + `docs/skills/hook-vetting.md` + `docs/skills/index.md` row.

## 2. Uniswap/hooklist schema and flow

Repo: https://github.com/Uniswap/hooklist. 5,299 hook files on 2026-12-05 (aggregate `hooklist.json`; `hooklist-vanilla-swap.json` is the 742-entry subset with `vanillaSwap: true`). By chain: robinhood 1,330, base 1,206, ethereum 1,174, unichain 704, bnb 284, arbitrum 211, others under 100 each.

### Hook file schema (`schema.json`, JSON Schema draft-07, `additionalProperties: false` at every level)

File path: `hooks/<chain>/<lowercased address>.json` (`scripts/validate.py` rejects uppercase names and case collisions).

| Block | Field | Type / rule |
|---|---|---|
| `hook` (required) | `address` | `^0x[a-fA-F0-9]{40}$`, required |
| | `chain` | enum of 22 chain slugs (arbitrum, arc, avalanche, base, blast, bnb, celo, ethereum, ink, linea, megaeth, monad, optimism, polygon, robinhood, soneium, tempo, unichain, worldchain, xlayer, zksync, zora), required |
| | `chainId` | integer, required |
| | `name` | 1-100 chars, required |
| | `description` | ≤500 chars, default "" |
| | `deployer` | address or "" |
| | `verifiedSource` | boolean, required (5,296 of 5,299 are true) |
| | `auditUrl` | `https://...` or "" |
| `flags` (required) | 14 booleans, all required | beforeInitialize, afterInitialize, beforeAddLiquidity, afterAddLiquidity, beforeRemoveLiquidity, afterRemoveLiquidity, beforeSwap, afterSwap, beforeDonate, afterDonate, beforeSwapReturnsDelta, afterSwapReturnsDelta, afterAddLiquidityReturnsDelta, afterRemoveLiquidityReturnsDelta. Decoded from the address bitmask (`scripts/compute_flags.py`, checked by `scripts/verify_flags.py`). |
| `properties` (required) | `dynamicFee` | boolean: `lpFeeOverride` returned from beforeSwap or `updateDynamicLPFee` called (768 true) |
| | `upgradeable` | boolean: proxy, delegatecall, mutable implementation, selfdestruct (105 true) |
| | `requiresCustomSwapData` | boolean: swaps with empty hookData fail or misbehave (186 true) |
| | `vanillaSwap` | boolean: once allowed, the swap behaves like a hookless pool; false if dynamic fee, custom data, return-delta flags, nested swaps/transfers, or state changes that alter later swaps; a hook that only *blocks* (reverts) still counts as vanilla (742 true) |
| | `swapAccess` | enum `none` (4,177), `temporal` (240), `allowlist` (176), `governance` (399), `other` (307) |

All properties are judged by reading verified source (Claude in CI with `.claude/prompts/classify-hook.md`). Nothing in the schema records observed behaviour; that is the gap Spar's behaviour block fills.

### Issue-to-bot-PR flow

1. Submitter opens an issue from `.github/ISSUE_TEMPLATE/submit-hook.yml` (chain dropdown, address required; name, description, deployer, audit URL optional). The issue gets the `submission` label.
2. `analyze-hook.yml` (on `issues: labeled`, label `submission`): fetches verified source (Etherscan / Blockscout / Sourcify / OKX parsers in `scripts/`), computes flags from the address, runs `anthropics/claude-code-action` with `classify-hook.md` to produce properties, name, description and a `warnings` list (the submitter's name and description are treated as untrusted suggestions), assembles the file (`scripts/assemble_hook.py`), opens a PR "Add <name> hook on <chain>" from the `hooklist-generator[bot]` app, and runs `gh pr merge --auto --rebase`.
3. On the PR: `validate.yml` (schema + flag bitmask) and `review-hook.yml` (Claude re-reads the on-chain source and approves or requests changes) run. Rebase-only merges.
4. `regenerate.yml` on main rebuilds `hooklist.json` (commits by `hook-registry-bot[bot]`).

The README says a listing **does not** mean Uniswap routes the hook; routing allowlisting is a separate HubSpot form (https://share.hsforms.com/15fMHwt6NTzuKuQdxw6nHwws8pgg).

Schema changes so far came only from maintainers (8 commits since 2026-02-26: chains added, constraints tightened, `vanillaSwap`/`swapAccess` added 2026-03-20). No outside schema PR has been merged, so we should propose ours as an issue first, then a small PR.

## 3. Outline: proposing an optional `behaviour` block (bullets, not PR text)

- **Why**: every hooklist property comes from reading source. 0x's Sept 2026 study and our own differential test show that the risk lies in run-time differences (quote vs trade, sell blocked, LP exit blocked) that source review can miss, especially for upgradeable hooks or behaviour that depends on the environment. An optional, evidence-linked block lets reviewers and routers see tested behaviour without changing any existing field.
- **Shape (draft)**: a new optional top-level `behaviour` object (the schema's root has `additionalProperties: false`, so this is a one-key addition to `properties` at the root; the `required` list stays the same):
  - `testedAt` (ISO date), `chainId`, `block` (fork block), `codehash` (keccak of runtime code at that block; a mismatch means the result is stale)
  - `tool` (`{name, version, url}`), `reportUrl` (https, public report), optional `attestation` (`{chainId, registry, uid}` for an on-chain verdict)
  - `results`: `quoteMatchesExecution` (bool), `maxQuoteGapBps` (int), `roundTripOk` (bool, buy then sell), `lpExitOk` (bool, add then remove), `envSensitive` (array of enum: `gasprice`, `origin`, `sender`, `coinbase`, `gaslimit`, `timestamp`, `none`)
  - `verdict`: enum `pass | warn | fail | untested`
- **Rules**: optional and additive, so existing files stay valid; the `https://` pattern on URLs as for `auditUrl`; enum values only, no free text (the classify prompt already treats submitter text as untrusted); `codehash` lets CI or a reader detect staleness.
- **Who writes it**: never the submitter's free text. Two options to offer maintainers: (a) the analyze-hook workflow calls a public checker API and fills the block; (b) the block is accepted only when `reportUrl` resolves and `codehash` matches on-chain (cheap CI check: `eth_getCode` + keccak).
- **Validation changes**: extend `schema.json`; add a `verify_behaviour.py` that checks codehash against chain and URL reachability; leave `validate.py` unchanged otherwise.
- **Site**: `site/src/types.ts` + a filter chip (like the `vanillaSwap`/`swapAccess` change of 2026-03-20).
- **Process**: open an issue first (maintainers own the schema), link the Spar report format and a sample file, offer a PR touching `schema.json`, one example hook file, `scripts/verify_behaviour.py` + test, and the site type. Keep it vendor-neutral (`tool` is any checker, not only Spar).
- **Risks to address up front**: stale results after upgrades (codehash), gaming by testing a different block (record the block), false sense of safety (the field says "tested behaviour at block N", not "safe"), and maintainers' review load (machine-checkable fields only).
