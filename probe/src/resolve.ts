// Find the pool to probe for a hook: known lists first (deployments, research targets, our own index), then
// PoolManager Initialize logs (by pool id, or a bounded recent-block scan filtered by hook). Picks the most
// liquid initialized pool via StateView.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createPublicClient,
  encodeAbiParameters,
  getAddress,
  http,
  keccak256,
  parseAbi,
  parseAbiItem,
  type Hex,
  type PublicClient,
} from "viem";
import { DATA_DIR, REPO_DIR, localDeployment, type ChainConfig } from "./config.ts";
import type { PoolKeyInput } from "./harness.ts";

export const INITIALIZE = parseAbiItem(
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
);
const STATE_VIEW_ABI = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)",
]);

export interface ResolvedPool {
  key: PoolKeyInput;
  poolId: Hex;
  liquidity: bigint;
  sqrtPriceX96: bigint;
  source: string;
  otherPools: number;
}

const clients = new Map<string, PublicClient>();
export function rpcClient(url: string): PublicClient {
  let c = clients.get(url);
  if (!c) {
    c = createPublicClient({ transport: http(url, { retryCount: 4, retryDelay: 800, timeout: 25_000, batch: { batchSize: 20, wait: 10 } }) }) as PublicClient;
    clients.set(url, c);
  }
  return c;
}

export function poolIdOf(k: PoolKeyInput): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [getAddress(k.currency0), getAddress(k.currency1), k.fee, k.tickSpacing, getAddress(k.hooks)],
    ),
  );
}

/** Walk any JSON and collect objects that look like a PoolKey (tolerant of field names in other streams' files). */
export function findPoolKeys(j: unknown, chainId?: number): PoolKeyInput[] {
  const found: PoolKeyInput[] = [];
  const seen = new Set<unknown>();
  const walk = (v: unknown, ctxChain?: number) => {
    if (!v || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) {
      for (const x of v) walk(x, ctxChain);
      return;
    }
    const o = v as Record<string, any>;
    const c = o.chainId !== undefined ? Number(o.chainId) : ctxChain;
    const hooks = o.hooks ?? o.hook;
    if (o.currency0 && o.currency1 && o.fee !== undefined && o.tickSpacing !== undefined && typeof hooks === "string") {
      if (chainId === undefined || c === undefined || c === chainId) {
        try {
          found.push({
            currency0: getAddress(o.currency0),
            currency1: getAddress(o.currency1),
            fee: Number(o.fee),
            tickSpacing: Number(o.tickSpacing),
            hooks: getAddress(hooks),
          });
        } catch {
          // malformed entry
        }
      }
    }
    for (const [k, x] of Object.entries(o)) {
      const childChain = /^\d+$/.test(k) ? Number(k) : c;
      walk(x, childChain);
    }
  };
  walk(j);
  return found;
}

function readJson(p: string): unknown {
  try {
    return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
  } catch {
    return null;
  }
}

function indexPath(chainId: number) {
  return join(DATA_DIR, `pools-${chainId}.json`);
}

/** Our own index of Initialize events seen in scans (data/, gitignored). */
export function readIndex(chainId: number): PoolKeyInput[] {
  const j = readJson(indexPath(chainId)) as { pools?: PoolKeyInput[] } | null;
  return j?.pools ?? [];
}

export function addToIndex(chainId: number, keys: PoolKeyInput[], scannedTo?: bigint, scannedFrom?: bigint) {
  const cur = (readJson(indexPath(chainId)) as any) ?? { pools: [] };
  const ids = new Set((cur.pools as PoolKeyInput[]).map(poolIdOf));
  for (const k of keys) if (!ids.has(poolIdOf(k))) cur.pools.push(k);
  if (scannedTo !== undefined) cur.scannedTo = Math.max(Number(cur.scannedTo ?? 0), Number(scannedTo));
  if (scannedFrom !== undefined) cur.scannedFrom = Math.min(Number(cur.scannedFrom ?? Number.MAX_SAFE_INTEGER), Number(scannedFrom));
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(indexPath(chainId), JSON.stringify(cur));
}

export function knownKeys(chain: ChainConfig): { key: PoolKeyInput; source: string }[] {
  const out: { key: PoolKeyInput; source: string }[] = [];
  if (chain.local) for (const k of findPoolKeys(localDeployment())) out.push({ key: k, source: "contracts/deployments/31337.json" });
  for (const k of findPoolKeys(readJson(join(REPO_DIR, "research", "targets.json")), chain.chainId)) out.push({ key: k, source: "research/targets.json" });
  for (const k of readIndex(chain.chainId)) out.push({ key: k, source: "local pool index" });
  return out;
}

function decodeInit(logs: any[]): PoolKeyInput[] {
  return logs.map((l) => ({
    currency0: getAddress(l.args.currency0),
    currency1: getAddress(l.args.currency1),
    fee: Number(l.args.fee),
    tickSpacing: Number(l.args.tickSpacing),
    hooks: getAddress(l.args.hooks),
  }));
}

/** Initialize logs over [from, to] in chunks, shrinking the chunk on range errors and backing off on 429. */
export async function scanInitialize(
  chain: ChainConfig,
  from: bigint,
  to: bigint,
  opts: { poolId?: Hex; onProgress?: (done: bigint, total: bigint) => void; stopWhen?: (keys: PoolKeyInput[]) => boolean } = {},
): Promise<PoolKeyInput[]> {
  const pub = rpcClient(chain.logsRpc);
  let chunk = BigInt(chain.logChunk);
  const keys: PoolKeyInput[] = [];
  let hi = to;
  while (hi >= from) {
    const lo = hi - chunk + 1n > from ? hi - chunk + 1n : from;
    try {
      const logs = await pub.getLogs({
        address: chain.poolManager,
        event: INITIALIZE,
        args: opts.poolId ? { id: opts.poolId } : undefined,
        fromBlock: lo,
        toBlock: hi,
      });
      const k = decodeInit(logs);
      keys.push(...k);
      opts.onProgress?.(to - lo, to - from);
      if (opts.stopWhen?.(keys)) break;
      hi = lo - 1n;
    } catch (e: any) {
      const msg = String(e?.details ?? e?.message ?? e);
      if (/429|rate/i.test(msg)) {
        await new Promise((r) => setTimeout(r, 2000));
      } else if (chunk > 500n) {
        chunk = chunk / 4n;
      } else {
        throw e;
      }
    }
  }
  return keys;
}

/** Pool id -> key through Blockscout's log API (no block-range limit), when the chain has one. */
async function blockscoutKey(chain: ChainConfig, poolId: Hex): Promise<PoolKeyInput | null> {
  if (!chain.blockscout) return null;
  const topic0 = "0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438";
  const url = `${chain.blockscout}/api?module=logs&action=getLogs&fromBlock=0&toBlock=latest&address=${chain.poolManager}&topic0=${topic0}&topic1=${poolId}&topic0_1_opr=and`;
  try {
    const r = await fetch(url, { headers: { "user-agent": "spar-probe/0.1" } });
    const j: any = await r.json();
    const log = j?.result?.[0];
    if (!log) return null;
    const [, c0, c1] = log.topics as Hex[];
    const data = (log.data as string).slice(2);
    const word = (i: number) => BigInt(`0x${data.slice(i * 64, i * 64 + 64)}`);
    const signed24 = (x: bigint) => {
      const v = Number(x & 0xffffffn);
      return v >= 0x800000 ? v - 0x1000000 : v;
    };
    return {
      currency0: getAddress(`0x${c0.slice(-40)}`),
      currency1: getAddress(`0x${c1.slice(-40)}`),
      fee: Number(word(0)),
      tickSpacing: signed24(word(1)),
      hooks: getAddress(`0x${data.slice(2 * 64 + 24, 3 * 64)}`),
    };
  } catch {
    return null;
  }
}

async function poolState(chain: ChainConfig, ids: Hex[]): Promise<Map<Hex, { sqrtPriceX96: bigint; liquidity: bigint }>> {
  const pub = rpcClient(chain.forkRpc);
  const res = new Map<Hex, { sqrtPriceX96: bigint; liquidity: bigint }>();
  await Promise.all(
    ids.map(async (id) => {
      try {
        const [s0, liq] = await Promise.all([
          pub.readContract({ address: chain.stateView, abi: STATE_VIEW_ABI, functionName: "getSlot0", args: [id] }),
          pub.readContract({ address: chain.stateView, abi: STATE_VIEW_ABI, functionName: "getLiquidity", args: [id] }),
        ]);
        res.set(id, { sqrtPriceX96: s0[0], liquidity: liq });
      } catch {
        // pool unreadable
      }
    }),
  );
  return res;
}

export interface ResolveOptions {
  /** Blocks to scan back for Initialize logs when the hook is not in any list. */
  scanBlocks?: number;
  onProgress?: (msg: string) => void;
}

export async function resolvePool(chain: ChainConfig, hook: Hex, poolId?: Hex, opts: ResolveOptions = {}): Promise<ResolvedPool | null> {
  const h = getAddress(hook);
  let candidates: { key: PoolKeyInput; source: string }[] = knownKeys(chain).filter((c) => c.key.hooks === h);

  if (poolId) {
    const pid = poolId.toLowerCase() as Hex;
    let hit = candidates.find((c) => poolIdOf(c.key).toLowerCase() === pid);
    if (!hit) {
      opts.onProgress?.("Looking up the pool's Initialize event");
      const k = await blockscoutKey(chain, pid);
      if (k) hit = { key: k, source: "Blockscout Initialize log" };
    }
    if (!hit) {
      const pub = rpcClient(chain.logsRpc);
      const latest = await pub.getBlockNumber();
      const span = BigInt(opts.scanBlocks ?? 2_000_000);
      const keys = await scanInitialize(chain, latest > span ? latest - span : 0n, latest, { poolId: pid, stopWhen: (k) => k.length > 0 });
      if (keys[0]) hit = { key: keys[0], source: "Initialize log scan" };
    }
    if (!hit) return null;
    if (hit.key.hooks !== h) throw new Error(`pool ${poolId} uses hook ${hit.key.hooks}, not ${h}`);
    candidates = [hit];
  } else if (candidates.length === 0) {
    const pub = rpcClient(chain.logsRpc);
    const latest = await pub.getBlockNumber();
    const span = BigInt(opts.scanBlocks ?? (chain.local ? 50_000 : 300_000));
    const from = latest > span ? latest - span : 0n;
    opts.onProgress?.(`Scanning the last ${span.toLocaleString()} blocks of Initialize events`);
    const keys = await scanInitialize(chain, from, latest);
    addToIndex(chain.chainId, keys, latest, from);
    candidates = keys.filter((k) => k.hooks === h).map((k) => ({ key: k, source: "recent Initialize log scan" }));
  }
  if (candidates.length === 0) return null;

  // De-duplicate and pick the most liquid initialized pool.
  const uniq = new Map<string, { key: PoolKeyInput; source: string }>();
  for (const c of candidates) uniq.set(poolIdOf(c.key).toLowerCase(), c);
  const ids = [...uniq.keys()] as Hex[];
  const state = await poolState(chain, ids.slice(0, 50));
  let best: ResolvedPool | null = null;
  for (const id of ids) {
    const s = state.get(id);
    const c = uniq.get(id)!;
    if (state.size > 0 && (!s || s.sqrtPriceX96 === 0n)) continue;
    const cand: ResolvedPool = {
      key: c.key,
      poolId: id,
      liquidity: s?.liquidity ?? 0n,
      sqrtPriceX96: s?.sqrtPriceX96 ?? 0n,
      source: c.source,
      otherPools: ids.length - 1,
    };
    if (!best || cand.liquidity > best.liquidity) best = cand;
  }
  return best;
}

const KNOWN_AMOUNTS: Record<string, bigint> = {
  ETH: 10n ** 15n,
  WETH: 10n ** 15n,
  USDC: 2_000_000n,
  USDT: 2_000_000n,
  USDT0: 2_000_000n,
  DAI: 2n * 10n ** 18n,
  WBTC: 5_000n,
  cbBTC: 5_000n,
};

/**
 * Probe size: ~1 bps of price impact against the pool's in-range liquidity, capped at a small known-token
 * amount so trades stay retail-sized. Falls back to 1/1000 of a token when liquidity is unknown (custom curves).
 */
export function chooseAmountIn(opts: {
  zeroForOne: boolean;
  sqrtPriceX96: bigint;
  liquidity: bigint;
  symbolIn?: string;
  decimalsIn?: number;
}): bigint {
  const cap = opts.symbolIn ? KNOWN_AMOUNTS[opts.symbolIn] : undefined;
  let amt: bigint | undefined;
  if (opts.liquidity > 0n && opts.sqrtPriceX96 > 0n) {
    const Q96 = 2n ** 96n;
    // token0 in: dx = 1e-4 * L / sqrtP ; token1 in: dy = 1e-4 * L * sqrtP
    amt = opts.zeroForOne ? (opts.liquidity * Q96) / opts.sqrtPriceX96 / 10_000n : (opts.liquidity * opts.sqrtPriceX96) / Q96 / 10_000n;
  }
  const fallback = 10n ** BigInt(Math.max(0, (opts.decimalsIn ?? 18) - 3));
  if (amt === undefined || amt === 0n) amt = cap ?? fallback;
  if (cap !== undefined && amt > cap) amt = cap;
  if (amt < 1_000n) amt = 1_000n;
  return amt;
}
