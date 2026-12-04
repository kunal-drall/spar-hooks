# Uniswap Trading API, X-Agent-Info and the Uniswap prize

Checked 2026-12-05, 02:15 to 02:50 IST. "Live" means I fetched it in that window. Anything marked **UNVERIFIED** was not confirmed against a primary source.

**Primary sources**
- OpenAPI spec (the machine-readable truth, 390 KB): https://trade-api.gateway.uniswap.org/v1/api.json (OpenAPI 3.0.0, "Token Trading" 1.0.0). The integration guide points AI builders to it.
- Docs as Markdown (append `.md` to any page): https://developers.uniswap.org/docs/api-reference.md, `.../trading/swapping-api/start-building/integration-guide.md`, `.../start-building/agent-attribution.md`, `.../supported-chains.md`, `.../faqs.md`, `.../common-errors.md`. Index: https://developers.uniswap.org/llms.txt (docs.uniswap.org/llms.txt redirects there).
- Routing source: github.com/Uniswap/routing-api @ `f5a8189` and github.com/Uniswap/uniroute-public @ `aa4d272`.
- The cached agent-attribution page in the scratchpad matches the live `.md` byte for byte (`diff` was clean).

## TL;DR
- **Yes, the quote shows every v4 hop's hook.** `quote.route[][]` items with `type: "v4-pool"` carry `hooks` (the hook address, or the zero address), plus `address` (the **v4 poolId, bytes32**), `fee`, `tickSpacing`, `tokenIn`, `tokenOut`, `amountIn`, `amountOut` and the pool state. This only applies to `routing: "CLASSIC"` quotes.
- `hooksOptions` exists, with exact values `V4_HOOKS_INCLUSIVE` (the default when `V4` is in `protocols`), `V4_HOOKS_ONLY` and `V4_NO_HOOKS`. There is **no parameter to exclude a single hook**.
- `X-Agent-Info: {"decision_origin":"autonomous","integration_name":"spar","version":"0.1.0"}`. A bad value comes back as `x-agent-info-status: malformed`; a good one gets no status header. I tested both live.
- The default rate limit is 6 requests per second per key. Keys are free and self-serve at developers.uniswap.org/dashboard.
- Base, Unichain and Ethereum are supported, and so are Unichain Sepolia (1301), Sepolia (11155111) and Base Sepolia (84532).

## 1. Endpoints
Base URL: `https://trade-api.gateway.uniswap.org/v1`. Auth: the `x-api-key` header (spec `securitySchemes.apiKey`).

| Endpoint | Purpose |
|---|---|
| `POST /check_approval` | Checks whether the wallet has approved the token. If not, it returns the approval transaction; otherwise `approval: null`. |
| `POST /quote` | Quote plus route, for a swap, bridge or wrap. The route is simulated, and failures land in `txFailureReasons`. May return `permitData` to sign. |
| `POST /swap` | Body is `{ quote, signature?, permitData?, safetyMode?, deadline?, simulateTransaction?, refreshGasPrice? }`. Returns `swap: {to, from, data, value, gasLimit, chainId, ...}`. The quote object, route included, is sent back **as is**. |
| `POST /order` / `GET /orders` | Submits and tracks gasless UniswapX orders, used when `routing` is `DUTCH_V2`, `DUTCH_V3`, `PRIORITY` or `LIMIT_ORDER`. |
| `GET /swaps` | Status by `txHashes` or `userOpHashes`. |
| Also | `/swap_5792`, `/swap_7702`, `/swap_4337`, `/plan` (chained or cross-chain), `/supported_chains`, `/tokens`, `/swappable_tokens`, `/lp/*` and others. 24 are documented in total, and the spec has 33 paths. |

**`/quote` body (spec `QuoteRequest`).** Required fields: `type` (`EXACT_INPUT` or `EXACT_OUTPUT`), `amount`, `tokenInChainId`, `tokenOutChainId`, `tokenIn`, `tokenOut`, `swapper`. Fields that matter to us:
- `protocols`: an array. The docs list `V2`, `V3`, `V4`, `UNISWAPX_V2` and `UNISWAPX_V3`. The spec enum adds `UNISWAPX` (deprecated) and `UNISWAPX_LATEST`. If you set `protocols`, `routingPreference` must be `BEST_PRICE`.
- `hooksOptions`: `V4_HOOKS_INCLUSIVE`, `V4_HOOKS_ONLY` or `V4_NO_HOOKS`. It is "ignored if `V4` is not passed in `protocols`", and the default is INCLUSIVE.
- `routingPreference`: `BEST_PRICE` or `FASTEST`. All other values are deprecated.
- `includeRouteCandidates: true` returns `routeCandidates` (alternative routes, but only as `routeString` and amounts).
- Also: `slippageTolerance`, `autoSlippage: "DEFAULT"`, `urgency`, `permitAmount`, `recipient`, `integratorFees`.

**Request headers (spec `components/parameters`).** `/quote` takes 7:

| Header | Notes |
|---|---|
| `x-api-key` | Required |
| `Content-Type` / `Accept` | Must be exactly `application/json` (common-errors.md) |
| `x-universal-router-version` | `2.0`, `2.1.1`, `2.1.2` (the default) or `2.2.0` (permissioned pools only). Use the same value across /quote and /swap. |
| `x-permit2-disabled` | `true` uses the proxy-approval flow and sets `permitData: null` |
| `x-erc20eth-enabled` | Native ETH input for UniswapX |
| `x-universal-router-swapsteps` + `x-api-experimental` | Opt in to Guidestar beta routing (EXACT_INPUT, chains 1, 8453 and 4663 only). Adds `quote.swapSteps`. |
| `x-agent-info` | See section 3. Accepted on /quote and /swap, among others. |

Response headers: `x-universal-router-version` (always present) and `x-agent-info-status` (present only when the value is malformed).

## 2. Hooks per hop (the key finding)
`QuoteResponse.quote` is a union (`ClassicQuote | DutchQuote(V2/V3) | PriorityQuote | BridgeQuote | WrapUnwrapQuote | ChainedQuote`). Only **`ClassicQuote`** has `route`:

```
route: Array<Array<V2PoolInRoute | V3PoolInRoute | V4PoolInRoute>>   // outer = split paths, inner = hops in order
V4PoolInRoute (spec, required*):
  type*        "v4-pool"
  address*     v4 poolId (bytes32). Spec pattern says 40-hex, but the example and routing-api use the poolId
  tokenIn*, tokenOut*   {address, chainId, symbol, decimals (string), buyFeeBps?, sellFeeBps?}
  fee*         string, hundredths of a bip ("500" = 0.05%; the spec text says "basis points", which is wrong)
  tickSpacing* number in schema, string in example ("10")
  hooks*       "The address of the hook for the pool, if any. If the pool has no hook, this field
               will be the null address (e.g. 0x0000000000000000000000000000000000000000)."
  sqrtRatioX96*, liquidity*, tickCurrent*   pool state the router used
  amountIn, amountOut                       per-hop amounts
  settleBeforeSwap   bool: "the pool's hook needs the swap input in the PoolManager before the swap
                     runs ... Send the field back to /swap unchanged."
```

Trimmed example from the spec (`components.responses.QuoteSuccess200.example`):
```json
{ "requestId": "34784ef4-...", "routing": "CLASSIC",
  "quote": { "chainId": 1, "tradeType": "EXACT_INPUT",
    "input":  { "amount": "2516", "token": "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599" },
    "output": { "amount": "996320746321162", "token": "0x0000000000000000000000000000000000000000" },
    "route": [[ {
      "type": "v4-pool",
      "address": "0x599326d9cd5e1ea0893305c87d5ec3199e7f05e94d72159f35dea381479a615e",
      "tokenIn":  { "chainId": 1, "decimals": "8",  "address": "0x2260FAC5...C599", "symbol": "WBTC" },
      "tokenOut": { "chainId": 1, "decimals": "18", "address": "0x0000000000000000000000000000000000000000", "symbol": "ETH" },
      "fee": "500", "tickSpacing": "10",
      "hooks": "0x0000000000000000000000000000000000000000",
      "liquidity": "82781860385007263", "sqrtRatioX96": "125814565506407615477027", "tickCurrent": "-267075",
      "amountIn": "2516", "amountOut": "993829944455359" } ]],
    "routeString": "[V4] 100.00% = WBTC -- 0.05% [0x5993...615e]ETH",
    "priceImpact": 0.14, "gasUseEstimate": "180350", "txFailureReasons": [], "quoteId": "62e83902-..." },
  "permitData": { "...": "Permit2 PermitSingle typed data" } }
```

**Source-code evidence.**
- routing-api `lib/handlers/schema.ts` L16-29 declares `V4PoolInRoute { type: 'v4-pool'; address; tokenIn; tokenOut; sqrtRatioX96; liquidity; tickCurrent; fee; tickSpacing; hooks; amountIn?; amountOut? }`: https://github.com/Uniswap/routing-api/blob/f5a81893b812b6745b1f8b7fa3a55a714cb9d89b/lib/handlers/schema.ts#L16-L29
- routing-api `lib/handlers/quote/quote.ts` L591-617 sets `address: v4PoolProvider.getPoolId(token0, token1, fee, tickSpacing, hooks).poolId` and `hooks: nextPool.hooks.toString()`: https://github.com/Uniswap/routing-api/blob/f5a81893b812b6745b1f8b7fa3a55a714cb9d89b/lib/handlers/quote/quote.ts#L591-L617
- The spec also defines `routeGraph.pools[]` (`protocol`, `address` = poolId, `hooks` "omitted when the pool has no hook (never the zero address)", `isDynamicFee`, `shareOfInputBps`), but it is marked `x-internal`, so we shouldn't count on it.
- `swapSteps[].v4Actions[].poolKey {currency0, currency1, fee, tickSpacing, hooks}` plus `hookData` is also `x-internal` and only appears for Guidestar quotes.

**Which hooks can show up at all.** From uniroute-public `src/lib/poolCaching/util/hookAdmission.ts` L49-95 (https://github.com/Uniswap/uniroute-public/blob/aa4d272ff07161dcf57bd77cfa65af85c6dc6a82/src/lib/poolCaching/util/hookAdmission.ts#L49-L95): a pool can be routed without vetting only if it has no hook, or "a hook with no swap or custom-accounting bits on a static-fee pool". Any hook with swap bits or a dynamic fee has to be on `HOOKS_ADDRESSES_ALLOWLIST` (3,499 lines, in `hooksAddressesAllowlist.ts`), a trusted factory list or the permissioned registry, and must not be on `hooksAddressesDenylist.ts`. The denylist has 9 addresses; one entry is commented "Known critical vulnerability". Uniswap's own wording on the allowlist: "The review only checks routing compatibility. It is not a security audit or an endorsement of any hook." (https://developers.uniswap.org/docs/ecosystem/builder-support/build-with-us)

## 3. X-Agent-Info
Source: https://developers.uniswap.org/docs/trading/swapping-api/start-building/agent-attribution and spec `components.parameters.agentInfoHeader`.
```
X-Agent-Info: {"decision_origin":"autonomous","integration_name":"spar","version":"0.1.0"}
```
- A JSON object with at most three fields:
  - `decision_origin` (**required**): exactly `autonomous` or `human_mediated`, case-sensitive.
  - `integration_name` (optional): a string of at most 256 UTF-16 units.
  - `version` (optional): a string of at most 256 UTF-16 units.
  - Extra keys are dropped, not rejected.
- The value counts as **malformed** in any of these cases:
  - the raw value is over 1024 bytes;
  - any byte falls outside printable ASCII `0x20-0x7E`, so escape non-ASCII as `\u`;
  - it is not a JSON object;
  - the header is sent twice (the two values get joined with ", ");
  - `decision_origin` is missing or has another value;
  - a string contains control characters, U+2028, U+2029 or U+FFFD.
- It is analytics only: it "never changes the response status, body, or any swap behavior".
- Don't put user IDs, wallet addresses, emails or keys in it.
- How to confirm it was recognised: the response header `x-agent-info-status: malformed` means it was dropped. **No status header** means it parsed, or wasn't sent. The gateway sets this header on errors too (400, 401, 403, 429, 404).
- **Live test (02:40 IST, no API key, empty body, so the API returned 400):** the valid header above came back with no status header, and `{"decision_origin":"robot"}` came back with `x-agent-info-status: malformed`. So we can test the header before we have a key.
- Call it server-side: CORS only allows a short origin list, so browser code can't read the header.

## 4. Rate limits and keys
- "By default, each API key is rate limited to 6 requests per second." To get more, use the Help form: https://developers.uniswap.org/docs?form=help (faqs.md; common-errors.md says "Most API keys ... 6 requests per second (RPS)").
- Going over returns `429 {"errorCode":"Ratelimited"}`. The advice is to pause all requests on the key, then retry.
- Keys: "sign up for a free developer account at https://developers.uniswap.org/dashboard/welcome. From there you can generate API keys". "No, the API is free to use." One older FAQ line still says "reach out to request an API key", but the self-serve dashboard is the current flow.
- **UNVERIFIED:** whether there is a daily cap. No page mentions one, and the dashboard needs a login. The FAQ says there are no usage dashboards yet.
- Keep the key server-side. A call without a key returns `401 {"errorCode":"Unauthorized","detail":"Unauthenticated api key or session"}` (tested live).

## 5. Chains
From https://developers.uniswap.org/docs/trading/swapping-api/supported-chains (live). The spec's `ChainId` enum agrees: `[1,10,56,130,137,143,196,324,480,1868,4217,4326,4663,5042,8453,10143,42161,42220,43114,57073,59144,81457,99901,7777777,1301,84532,11155111]`.

| Chain | ID | Trading API | UR 2.1.2 (default) | UniswapX |
|---|---|---|---|---|
| Ethereum | 1 | yes | `0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85` | V2 |
| Base | 8453 | yes | `0xd6145b2D3F379919E8CdEda7B97e37c4b2Ca9c40` | V2, V3 |
| Unichain | 130 | yes | `0xD1b797D92d87B688193A2B976eFc8D577D204343` | V3 |
| Unichain Sepolia | 1301 | yes (testnet) | `0xDf38F24fE153761634Be942F9d859f3DBA857E95` | no |
| Sepolia | 11155111 | yes (testnet) | `0x7E4f6c5e954Da5c61B3423D81E2277431Ac043f3` | no |
| Base Sepolia | 84532 | yes (testnet) | `0x8702463e73f74d0b6765aBceb314Ef07aCb92650` | no |

The page says "All listed testnets above are accessible via the API." These addresses match `research/addresses.md`. **UNVERIFIED:** whether testnet quotes actually find our bait pools. The router only indexes pools it discovers (by TVL ranking, subgraph and the allowlist), so a fresh 1301 pool with a swap-bit hook will likely **not** be routed.

## 6. Prize requirements (ETHGlobal Agentic Markets, Uniswap Foundation)
**The live page could not be read.** https://ethglobal.com/events/agenticmarkets/prizes (and `/prizes/uniswap`, `/info/details`) returns Cloudflare's "Just a moment..." 403 to curl and WebFetch. Reading it through a reader proxy was blocked by policy, and I did not try any other way around it. The scratchpad file `hooks/prize.json` is **not** ETHGlobal data: it is the Atrium/UHI Notion hook directory. The text below comes from copies in other teams' public repos (untrusted, but they agree with each other). **Re-read the live page in a browser before submitting.**

- **Track:** "Build with Uniswap", $3,000 (1st $1,500, 2nd $1,000, 3rd $500), plus a Continuity-only pool of $2,000 (2 x $1,000) "with identical requirements". Pool total $5,000. Source: AgenticPlace/marketspace `docs/PRIZES.md`, a same-event copy; our earlier session notes say the same.
- **Scope**, as worded in the ETHOnline 2026 copy (pnupu/leash `wiki/sponsors/uniswap-foundation.md`): "Build on or integrate any part of the Uniswap stack, including the Uniswap API, the Uniswap AMM (v2, v3, or v4), CCA, or any other Uniswap protocol. This also includes new v4 hooks, extensions or improvements to official Uniswap repositories, and tooling or solutions built for the broader ecosystem."
- **Deadline:** "Sunday, December 6th 2026 at 12:00 pm EST" (22:30 IST); "Late submissions won't be accepted". Source: dorakingx/clauseguard `docs/official-rules.md`, read in a signed-in browser.

Checklist ("Qualification requirements", wording from the ETHOnline copy; the Agentic Markets copies paraphrase the same four points):
- [ ] "A public GitHub repository with open-source code." Our repo `kunal-drall/spar-hooks` is **private right now** and must be made public before submitting. A LICENSE file is already at the root.
- [ ] "A `FEEDBACK.md` file in the repo." Put it at the repo root.
- [ ] "A completed submission to the Uniswap Developer Feedback Form (https://developers.uniswap.org/hackathon-feedback) that includes the link to your FEEDBACK.md file."
- [ ] "README must clearly point to the relevant contracts and lines of code so the integration can be verified."
- Penalty if any of these is missing: "Submissions without it will be reviewed and audited before winners are finalized."
- **Nothing beyond these four was found.** None of the copies requires the Trading API, X-Agent-Info, specific chains or Uniswap AI skills. The resources list includes Uniswap AI (github.com/Uniswap/uniswap-ai), the docs, the dashboard and the Help form.

**Things we might miss**
1. The feedback form has **no field for the FEEDBACK.md link** (I checked the live form fields). Paste the GitHub link into "What did you build?" and "Any additional feedback?".
2. Required form fields: first name, email, Telegram handle, which hackathon ("ETHGlobal Agentic Markets"), whether you completed a project, what you built, whether it's AI or agentic, whether the integration succeeded, time to first integration, two 1-5 ratings, plans to continue, support types used, and accepting the Terms. The user has to submit it from their own account.
3. README links should be permalinks with a commit SHA and `#Lx-Ly` ranges (GuardedSwap, the probe, the Trading API client), not links to branch heads.
4. Pick "Uniswap Foundation" in the partner step of the ETHGlobal submission form (up to 3 partners; tracks from one partner count as one).
5. General ETHGlobal rules (from our 2026-12-04 notes and clauseguard's copy):
   - demo video 2-4 min, at least 720p, no AI voiceover, not sped up;
   - work started after kickoff (Classic track);
   - "large single commits or missing histories may be disqualified";
   - AI use must be attributed by file or part, and "you must include all spec files, prompts, and planning artifacts". `docs/AI_ATTRIBUTION.md` and `specs/` cover this.
6. FEEDBACK.md should describe real friction we hit. Candidates: the poolId vs 40-hex `address` schema mismatch, `fee` described as "basis points", no per-hook exclude parameter, `routeGraph` being internal, and the allowlist review not being a security check.

## 7. Unverified
- The exact live wording, amounts and requirements of the Agentic Markets Uniswap section (Cloudflare blocked it; everything above is from secondhand copies).
- A real `/quote` response with a non-zero `hooks` value and `settleBeforeSwap`. That needs an API key; the spec and source show the shape.
- Whether `routeGraph`, `swapSteps` or `routeCandidates` reach external API keys.
- Whether there are daily or monthly quotas beyond 6 RPS.
- Whether testnet (1301 or 11155111) quotes route through freshly deployed hooked pools. Probably not, given the admission gate.
- The criteria page "Routing for hooked pools" (support.uniswap.org) returned 403. The admission rule above comes from uniroute-public source instead.

## What this means for Spar
- **The agent can read every hop's hook address from `/quote` before calling `/swap`.** Walk `quote.route[][]`, take every `type == "v4-pool"` item, and look up `hooks` (skipping the zero address) in our verdict registry. Use `address` (the poolId) plus `fee` and `tickSpacing` to rebuild the PoolKey for GuardedSwap. Treat `settleBeforeSwap: true` as a hook-risk signal.
- Force a visible route with `protocols: ["V2","V3","V4"]`. UniswapX quotes have no `route`, so hooks are invisible there. If any hook fails, re-quote with `hooksOptions: "V4_NO_HOOKS"` (or drop `V4`). That is the only fallback the API offers, because single hooks can't be excluded.
- Close the gap between quote and swap: decode the `/swap` calldata with `CommandParser.parseCalldata(data, UniversalRouterVersion.V2_1_2)` (SDK 5.12.0 or later) and check that every v4 PoolKey's `hooks` matches what we vetted. Also re-check the hook codehash right before signing.
- Pitch: Uniswap's own routing admits swap-bit hooks only through a hand-kept allowlist, and that review "is not a security audit". Spar is the missing security check, for allowlisted hooks and for the many hooks that agents reach outside the Trading API.
- Send `X-Agent-Info: {"decision_origin":"autonomous","integration_name":"spar","version":"<semver>"}` on every call and log `x-agent-info-status`. It costs nothing, it isn't a prize requirement, and it works as evidence for FEEDBACK.md and the demo.
