# Finding the pools that use a given hook

Problem: the engine gets a hook address and needs at least one live pool (full PoolKey) to probe. The PoolManager's `Initialize` event indexes `id`, `currency0` and `currency1` but **not** `hooks`, so you can't filter logs by hook on the node.

`Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)`, topic0 `0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438`. Data words: `[0] fee, [1] tickSpacing, [2] hooks, [3] sqrtPriceX96, [4] tick`. So `hooks` = the last 40 hex chars of data word 2 (`data[2+128+24 : 2+192]` in a 0x-prefixed string).

Everything below was tested on 2026-12-05 against the endpoints in `research/addresses.md`.

## Recommendation

**Primary: deploy-anchored Initialize scan (no API key).** A pool can only be initialized after its hook exists, and in practice almost immediately after:

| Sample (random swap-flag hooks from hooklist) | Deploy block | First Initialize with that hook | Gap |
|---|---|---|---|
| Unichain, 4 hooks | 19.0M-21.7M | same block | 0 blocks (pool created in the deploy tx) |
| Ethereum `0x4cd6…c0cc` | 25,322,770 | 25,322,801 | 31 blocks |
| Ethereum `0x23ae…20cc` | 25,698,314 | 25,698,331 | 17 blocks |
| Ethereum `0xf6ce…e0cc` | 26,158,159 | 26,158,341 | 182 blocks |

7 of 7 had their first pool within 182 blocks of deployment. So:

1. **Deploy block.**
   - Ethereum and Unichain: one Blockscout call (no key) returns `blockNumber`.
   - Base: `base.blockscout.com` serves a Cloudflare challenge to scripts, so binary-search `eth_getCode(hook, block)` between `v4StartBlock` (in `addresses.json`) and head. It needs an archive RPC (`https://base.gateway.tenderly.co` or `https://mainnet.base.org`; `base-rpc.publicnode.com` only has about 10M blocks of state). That is about 25 calls, measured at 12-16 s.
2. **Scan the first window** `[deploy, deploy + W)` for Initialize logs and keep those whose `hooks` word matches. Use W = 50,000 on Tenderly (Ethereum, Unichain, Sepolia) or `base-rpc.publicnode.com` (Base, only for the last ~9M blocks); otherwise use 1,000-block chunks on `mainnet.unichain.org` / `sepolia.unichain.org`. One call usually suffices.
3. **Also scan the latest window** `[head - W, head]`. Factory-style hooks that many launchpad pools share (the same hook in hundreds of pools) create new pools continuously, and the first pool is often dead.
4. **Pick a live pool**: batch `StateView.getLiquidity(poolId)` and `getSlot0(poolId)`, and keep the highest in-range liquidity with `sqrtPriceX96 != 0`.
5. **Rebuild and check the PoolKey** from the log (`currency0` = topic2, `currency1` = topic3, fee, tickSpacing, hooks), and assert `keccak256(abi.encode(key)) == poolId`.

If step 2 finds nothing (rare: a hook deployed long before anyone used it), keep stepping forward in windows up to a cap (for example 40 windows), then fall back.

**Fallback: Uniswap v4 subgraph on The Graph (needs a free API key from https://thegraph.com/studio/apikeys/).** One query returns every pool for a hook, sorted by TVL:

```bash
curl -s -X POST -H 'Content-Type: application/json' \
  "https://gateway.thegraph.com/api/$GRAPH_API_KEY/subgraphs/id/DiYPVdygkfjDWhbxGSqAQxwBKmfKnkWQojqeM2rkLb3G" \
  --data '{"query":"{ pools(first: 5, where: {hooks: \"0x4cd6ccb0d373defe9fb426bd291664a25252c0cc\"}, orderBy: totalValueLockedUSD, orderDirection: desc) { id token0 { id } token1 { id } feeTier tickSpacing hooks liquidity totalValueLockedUSD createdAtBlockNumber } }"}'
```

- That subgraph ID is the Ethereum mainnet v4 subgraph from Uniswap's docs (https://developers.uniswap.org/docs/ecosystem/subgraphs/overview). The docs say public deployments are "not official deployments and may not be actively maintained".
- **Base and Unichain subgraph IDs are not in Uniswap's docs**; look them up on https://thegraph.com/explorer (search "Uniswap v4 Base") and confirm the deployment is synced. Unverified.
- Without a key the gateway answers `{"errors":[{"message":"auth error: missing authorization header"}]}` (tested).
- The `Pool` entity has `hooks: String`, `tickSpacing`, `feeTier`, `liquidity` (schema: https://developers.uniswap.org/docs/ecosystem/subgraphs/concepts/v4/entities). `feeTier` for a dynamic-fee pool is the flag value `8388608` (0x800000), not a real fee.

## Example requests that work (no key)

Ethereum, hook `0x4cd6ccb0d373defe9fb426bd291664a25252c0cc`:

```bash
# 1. deploy block (Blockscout, Ethereum or Unichain; returns blockNumber 25322770)
curl -s "https://eth.blockscout.com/api?module=contract&action=getcontractcreation&contractaddresses=0x4cd6ccb0d373defe9fb426bd291664a25252c0cc"
#    Unichain: https://unichain.blockscout.com/api?module=contract&action=getcontractcreation&contractaddresses=<hook>

# 2. Initialize logs for 50,000 blocks from the deploy block (2,940 logs, 2 with this hook)
curl -s -X POST -H 'Content-Type: application/json' https://mainnet.gateway.tenderly.co --data '{
  "jsonrpc":"2.0","id":1,"method":"eth_getLogs","params":[{
    "address":"0x000000000004444c5dc75cB358380D2e3dE08A90",
    "topics":["0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438"],
    "fromBlock":"0x1826512","toBlock":"0x1832861"}]}' \
| jq '[.result[] | select(.data[154:194] == "4cd6ccb0d373defe9fb426bd291664a25252c0cc") | {poolId: .topics[1], block: .blockNumber}]'
# -> first match poolId 0x98c1470b4e1b3257cd82bde586c1128c3b2e4232bcb09b3135c88dd8579c252c at block 25322801

# 3. live liquidity (StateView, Ethereum)
cast call 0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227 "getLiquidity(bytes32)(uint128)" <poolId> -r https://mainnet.gateway.tenderly.co
cast call 0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227 "getSlot0(bytes32)(uint160,int24,uint24,uint24)" <poolId> -r https://mainnet.gateway.tenderly.co
```

Base deploy block without Blockscout (binary search, archive RPC):

```bash
# lo = 25350988 (Base v4StartBlock), hi = latest; ~25 iterations of:
cast code <hook> -r https://base.gateway.tenderly.co -B <mid>   # "0x" => not deployed yet at <mid>
```

poolId to PoolKey without logs (works when anyone ever minted a position through PositionManager in that pool):

```bash
# PositionManager.poolKeys(bytes25) takes the first 25 bytes of the poolId
cast call 0x7C5f5A4bBd8fD63184577525326123B519429bDc "poolKeys(bytes25)(address,address,uint24,int24,address)" 0x<first 50 hex chars of poolId> -r https://base-rpc.publicnode.com
```

For the engine: `probe/src/resolve.ts` already has a chunked `scanInitialize`, a Blockscout poolId lookup and a recent-block scan filtered by hook. The missing piece is **the deploy-block anchor**: get the creation block (Blockscout `getcontractcreation`, otherwise an `eth_getCode` binary search from `v4StartBlock`), then scan forward from it, plus the recent window. The research scripts that built `targets.json` do exactly this in about 60 lines of stdlib Python (binary search, windowed `eth_getLogs`, word-2 filter, batched StateView calls). They are not committed; ask if you want them under `research/tools/`.

## Options compared

| Option | Key? | Hook → pools directly? | Coverage | Cost / latency | Verdict |
|---|---|---|---|---|---|
| **Deploy-anchored Initialize scan** (RPC) | No | Yes, after a client-side filter on data word 2 | All chains, all pools | 1-26 calls; 12-25 s with a binary search, ~2 s with Blockscout creation lookup | **Primary** |
| Full Initialize history scan (RPC) | No | Same filter | All pools, but huge: Base had 1,421 Initialize logs in 50k blocks (~28 h), Ethereum 5,317 in 50k blocks | 800+ calls per chain on 50k-range RPCs, many thousands on 1k-range ones | Only for offline indexing, not per request |
| Blockscout Etherscan-style `getLogs` | No | Same filter | Ethereum, Unichain; **Base blocked by Cloudflare** for scripts | 1,000 logs per call (~3 s, ~0.9 MB), any block range. After ~11 quick calls it answered "Too many requests. Increase limits now at https://dev.blockscout.com" | Good backend for Ethereum/Unichain scans and the creation-block lookup. All of Unichain's v4 history (12,081 pools on 2026-12-05) took 11 pages plus an RPC scan of the tail. Page by `fromBlock = last block seen` and dedupe on (txHash, logIndex); the last page repeated itself |
| Uniswap v4 subgraph (The Graph) | **Yes** (free tier) | **Yes**, `pools(where:{hooks})` | Ethereum ID documented; Base/Unichain IDs must be found on the explorer | 1 call | **Fallback**, and best if the team gets a key |
| Uniswap/hooklist data | No | **No**: hook addresses, flags and properties only, no pools | 5,299 hooks | 1 download (`hooklist.json`, 6.7 MB) | Use for hook metadata and flags, not pools |
| GeckoTerminal API (`api.geckoterminal.com/api/v2`) | No | **No hook field**. v4 pools appear with `address` = poolId; dex ids `uniswap-v4-base`, `uniswap-v4-unichain`, `uniswap-v4-ethereum` | Top pools by volume or tx count, 20 per page, 10 pages | Rate limit far below the documented 30/min in practice (we got 429s at ~1 call / 2.5 s) | Good for "active pools → hooks" (resolve with PositionManager.poolKeys); not for hook → pools |
| DexScreener API (`api.dexscreener.com`) | No | **No hook field**. v4 pools have `labels: ["v4"]`, `pairAddress` = poolId, `dexId` `uniswap` (also forks such as `quickswap` v4) | Pairs per token (`/token-pairs/v1/{chain}/{token}`), search | 300 req/min on pair endpoints (DexScreener docs) | Same use as GeckoTerminal: pair → pools |
| Dune | **Yes** (API key; free tier exists) | Yes, via SQL on decoded Initialize events (table names like `uniswap_v4_base.PoolManager_evt_Initialize`, unverified) | Full history | Query credits, minutes of latency | Offline analysis only |
| Envio HyperRPC/HyperSync | **Yes** now (`"Your token is malformed"` without a token) | Same filter, very fast full scans | Many chains | Fast | Only if the team makes a token |
| Uniswap Trading API `/quote` | **Yes** | Pair → the v4 pools the router would use, with `hooks` per hop (see `research/trading-api.md`) | Only routed pools (allowlisted swap hooks) | 1 call | Use in the agent flow (vet hops before `/swap`), not for discovery by hook |

## The reverse question: which hooks are active right now (used for targets.json)

To build a list of live hooked pools, go from activity to hooks rather than from hooks to pools:

1. Sample PoolManager `Swap` logs (topic0 `0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f`, `topics[1]` = poolId) over a few short windows. Measured density on 2026-12-05:
   - Base: 188 swaps in 200 blocks.
   - Unichain: 6,466 swaps in 2,000 blocks across only 74 pools.
   - Ethereum: 3,129 swaps in 200 blocks.
2. Batch `PositionManager.poolKeys(bytes25(poolId))` to get the `hooks` field. This resolved 48% of Base pools, 96% of Unichain pools and 91% of Ethereum pools. The rest were never touched by PositionManager and need the Initialize log by poolId.
3. Join with hooklist and check liquidity.

JSON-RPC batch limits seen:
- `mainnet.unichain.org` rejects batches over ~10 calls (`413 too many RPC calls in batch request`).
- Tenderly stalled on 40-call batches and returned 429 under sustained use.
- publicnode handled 10-40.

## Notes and gotchas

- Free RPC range limits differ widely (50 to 50,000 blocks); catch HTTP 400/403 and shrink the window. `mainnet.base.org` answered `request limit reached` to every `eth_getLogs` we sent.
- `base-rpc.publicnode.com` logs and state only go back ~9-10M blocks (~6-7 months). For older Base hooks, scan the first window in 1,000-block chunks on `base.gateway.tenderly.co` (about 50 calls for 50k blocks), or use the subgraph.
- Native ETH pools use `currency0 = 0x0000…0000`.
- A hook can serve pools that were initialized but never funded. Always check `getLiquidity > 0`, and for probes prefer pools whose tick range actually holds liquidity at the current tick (in-range liquidity is what `getLiquidity` returns).
- To go from poolId to PoolKey: either `getLogs` Initialize with `topics: [INIT, poolId]` (selective, but the range limits still apply on most RPCs; Blockscout accepts any range) or `PositionManager.poolKeys(bytes25(poolId))` (one `eth_call`; empty if no position was ever minted through PositionManager).
