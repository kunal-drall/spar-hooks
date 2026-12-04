# Uniswap v4 addresses and public RPCs

Machine-readable copy: `research/addresses.json` (top-level keys per chain: `poolManager`, `v4Quoter`, `stateView`, `positionManager`, `universalRouter`, `permit2`, `poolSwapTest`, `poolModifyLiquidityTest`, `rpc.fork`, `rpc.logs`). Chain 31337 (our local anvil fork of Unichain Sepolia) is included with the 1301 addresses.

**Sources**
- Uniswap deployments feed: https://developers.uniswap.org/deployments.json (version 1.0.0, generated 2026-11-09, built from github.com/Uniswap/contracts at `3b872969`).
- Uniswap v4 deployments page: https://docs.uniswap.org/contracts/v4/deployments (local copy `research/_ref/dep.md`). It agrees with the feed for every contract below except the unversioned "Universal Router" row (see the note under the table).

**Check (2026-12-05 ~02:10 IST)**: `cast code <address> -r <rpc>` returned bytecode for every address in this file (sizes and code hashes are in the JSON). For V4Quoter, StateView, PositionManager, every UniversalRouter, PoolSwapTest and PoolModifyLiquidityTest I also called `poolManager()` (or `manager()` for the test routers), and each returned the PoolManager listed for the same chain.

## Addresses

| Contract | Ethereum (1) | Base (8453) | Unichain (130) | Unichain Sepolia (1301) | Sepolia (11155111) |
|---|---|---|---|---|---|
| PoolManager | `0x000000000004444c5dc75cB358380D2e3dE08A90` | `0x498581fF718922c3f8e6A244956aF099B2652b2b` | `0x1F98400000000000000000000000000000000004` | `0x00B036B58a818B1BC34d502D3fE730Db729e62AC` | `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543` |
| V4Quoter | `0x99bd42B2B22e531f283b7F8a86dFf631EB16A9D1` | `0xE1A6C5803e3c44368b171BD680c7D32dfc92CA47` | `0xF885781cB68A0BE66AA2AC7eDa5Fe72Bde7dA907` | `0x572B9cDBcd8c2b8F3Fe849B9d250F35284455d7f` | `0x68aFa8b853cAa7a2D40B0F6AEE5C4DbC147C8244` |
| StateView | `0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227` | `0xA3c0c9b65baD0b08107Aa264b0f3dB444b867A71` | `0x86e8631A016F9068C3f085fAF484Ee3F5fDee8f2` | `0xc199F1072a74D4e905ABa1A84d9a45E2546B6222` | `0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C` |
| PositionManager | `0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e` | `0x7C5f5A4bBd8fD63184577525326123B519429bDc` | `0x4529A01c7A0410167c5740C487A8DE60232617bf` | `0xf969Aee60879C54bAAed9F3eD26147Db216Fd664` | `0x429ba70129df741B2Ca2a85BC3A2a3328e5c09b4` |
| UniversalRouter (v2.1.2, current) | `0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85` | `0xd6145b2D3F379919E8CdEda7B97e37c4b2Ca9c40` | `0xD1b797D92d87B688193A2B976eFc8D577D204343` | `0xDf38F24fE153761634Be942F9d859f3DBA857E95` | `0x7E4f6c5e954Da5c61B3423D81E2277431Ac043f3` |
| Permit2 | `0x000000000022D473030F116dDEE9F6B43aC78BA3` | same | same | same | same |
| PoolSwapTest | n/a | n/a | n/a | `0x9140a78c1A137c7fF1c151EC8231272aF78a99A4` | `0x9B6b46e2c869aa39918Db7f52f5557FE577B6eEe` |
| PoolModifyLiquidityTest | n/a | n/a | n/a | `0x5fa728C0A5cfd51BEe4B060773f50554c0C8A7AB` | `0x0C478023803a644c94c4CE1C1e7b9A087e411B0A` |

Other UniversalRouter deployments (all have code and point at the right PoolManager):

| Version | Ethereum | Base | Unichain | Unichain Sepolia | Sepolia |
|---|---|---|---|---|---|
| v2.2 | `0xab863E752Bf67D8DCDD929EaAe9Be9dc83Fb3BbB` | `0xBE2257d1aAfBE6B73F67A9ac971C2F0B344Bb3c5` | none listed | none listed | `0x5093f1CDED83d99FfEd6602dA6260672ae16787c` |
| v2.1.1 | `0x4C82D1fBFe28C977cBB58D8C7FF8FCF9F70a2cCA` | `0xFdf682F51FE81Aa4898F0AE2163d8A55c127fbC7` | `0xFdf682F51FE81Aa4898F0AE2163d8A55c127fbC7` | none listed | `0x7DfD4F31be6814D2906BDE155c3e1B146EAc1468` |
| v2.0 (the docs page's unversioned "Universal Router" row) | `0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af` | `0x6fF5693b99212Da76ad316178A184AB56D299b43` | `0xEf740bf23aCaE26f6492B10de645D6B98dC8Eaf3` | `0xf70536B3bcC1bD1a972dc186A2cf84cC6da6Be5D` | `0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b` |

Notes for the engine and contracts streams:
- What a hook sees during a quote: the PoolManager calls the hook, so inside the hook `msg.sender == PoolManager` and the first hook argument `sender == V4Quoter`. For a real trade `sender` is whoever called `PoolManager.swap`: the UniversalRouter (v4 router), PoolSwapTest, or our own router. A hook keyed on `sender == V4Quoter` is the simplest quote/trade lie.
- V4Quoter simulates by reverting inside `PoolManager.unlock` with `QuoteSwap(uint256)` and catching it, so it never changes state, but its functions are not `view`: call them with `eth_call` (or a normal call inside a fork test), not `staticcall`, because the swap writes transient storage.
- PoolSwapTest/PoolModifyLiquidityTest only exist on testnets. On mainnet forks, use the UniversalRouter or our own swap router deployed into the fork.
- PoolManager event topics (also in the JSON `_meta`): Initialize `0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438`, Swap `0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f`, ModifyLiquidity `0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec`.

## v4 start blocks

First block where the PoolManager has code (binary search on `eth_getCode`; the Ethereum value matches Blockscout's creation record). No v4 pool can exist before it, so log scans start here.

| Chain | v4StartBlock |
|---|---|
| 1 | 21,688,329 |
| 8453 | 25,350,988 |
| 130 | 0 (genesis predeploy) |
| 1301 | 7,092,034 |
| 11155111 | 7,258,946 |

## Public RPCs (tested 2026-12-05)

Test: `eth_getLogs` on the PoolManager Initialize topic over growing block ranges, and `eth_getStorageAt` on the PoolManager at 100 / 1,000 / 20,000 / 500,000 blocks back (archive check). "Archive" matters for anvil forks: a fork lazily fetches state at the fork block, so a non-archive endpoint breaks once the fork block falls out of its ~100-1,000-block window (about 2-15 minutes on 1-2 s chains).

| Chain | Use for forks | Use for log scans | getLogs max range | Archive state | Notes |
|---|---|---|---|---|---|
| 1 | `https://mainnet.gateway.tenderly.co` | same | 50,000 OK (5,317 logs) | yes | Best free Ethereum endpoint found |
| 1 | | `https://ethereum-rpc.publicnode.com` | 10,000 | no (403 after ~1,000 blocks) | "Archive requests require a personal token" |
| 1 | `https://eth.drpc.org` (fallback) | | 100 | yes | Free plan: "ranges over 100 blocks are not supported" |
| 1 | | `https://rpc.flashbots.net` | 2,000 | yes | |
| 1 | | | 50 | | `https://1rpc.io/eth`: too small to scan |
| 8453 | `https://base-rpc.publicnode.com` | same | 50,000 (1,421 logs in 3.5 s); 100,000 rejected | partial: 10M blocks back OK, 30M not | Best free Base endpoint found; use `base.gateway.tenderly.co` or `mainnet.base.org` for old-state lookups |
| 8453 | `https://mainnet.base.org` (fallback) | | 429 on first try | yes | Base says it is rate limited, not for production |
| 8453 | | `https://base.gateway.tenderly.co` | 1,000 without key | yes | |
| 8453 | | | 100 | yes | `https://base.drpc.org` |
| 130 | `https://mainnet.unichain.org` | | 1,000 | yes | Official endpoint |
| 130 | `https://unichain.gateway.tenderly.co` (fallback) | `https://unichain.gateway.tenderly.co` | 50,000 | yes | Only 4 Initialize logs in the last 50,000 blocks (~14 h) |
| 130 | | | 1,000 | no | `https://unichain-rpc.publicnode.com` |
| 130 | | | 100 | yes | `https://unichain.drpc.org` |
| 1301 | `https://sepolia.unichain.org` | same | 1,000 | yes | Official endpoint |
| 1301 | | `https://unichain-sepolia-rpc.publicnode.com` | 10,000 | no (pruned after ~10,000 blocks) | "pruned history unavailable" |
| 1301 | `https://unichain-sepolia.drpc.org` (fallback) | | 100 | yes | |
| 11155111 | `https://sepolia.gateway.tenderly.co` | same | 50,000 (902 logs) | yes | |
| 11155111 | | `https://ethereum-sepolia-rpc.publicnode.com` | 50,000 | no | |
| 11155111 | `https://sepolia.rpc.thirdweb.com` (fallback) | | 1,000 | yes | |
| 11155111 | | | | | `https://rpc.sepolia.org` is dead (404); `https://sepolia.drpc.org` is not on drpc's free plan |

Dead or unusable without a key on the test date: `eth.llamarpc.com` and `base.llamarpc.com` (HTTP 525), `cloudflare-eth.com` (`Cannot fulfill request`), `eth.merkle.io` (429), Blast API (shut down), `0xrpc.io` (no DNS).

Practical advice:
- Scan logs in chunks of at most 1,000 blocks unless you are on an endpoint marked 50,000 above; catch HTTP 400/403/429 and shrink or back off.
- Fork at an explicit block (`anvil --fork-url <archive rpc> --fork-block-number <n>`) and cache it (anvil `--fork-retry-backoff`, `--compute-units-per-second`) so repeated probes don't hammer the RPC.
- Public endpoints change without notice; keep the URL in `.env` with these as defaults.
