// Paths, .env loading and per-chain configuration for the engine.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, type Hex } from "viem";

export const ENGINE_VERSION = "0.1.0";
export const PROBE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
export const REPO_DIR = dirname(PROBE_DIR);
export const HARNESS_DIR = join(PROBE_DIR, "harness");
export const DATA_DIR = join(PROBE_DIR, "data");

/** Load probe/.env into process.env (values already set in the environment win). */
export function loadEnv(): void {
  const p = join(PROBE_DIR, ".env");
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trimStart().startsWith("#")) continue;
    const v = m[2].replace(/^["']|["']$/g, "");
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
loadEnv();

export interface ChainConfig {
  chainId: number;
  name: string;
  slug: string;
  poolManager: Hex;
  quoter: Hex;
  stateView: Hex;
  positionManager?: Hex;
  /** First block with a v4 PoolManager on this chain (lower bound for deploy-block searches). */
  v4StartBlock?: number;
  forkRpc: string;
  logsRpc: string;
  /** An RPC with full archive state (deploy-block binary search). */
  archiveRpc?: string;
  /** A normal priority fee for a real swap on this chain, in wei. */
  tipWei: bigint;
  /** Seconds per block (later-block probe runs warp by this). */
  blockTime: number;
  /** Max block range for one eth_getLogs call on logsRpc. */
  logChunk: number;
  blockscout?: string;
  mainnet: boolean;
  /** Our local demo chain (anvil fork with bait pools). */
  local: boolean;
}

// Fallbacks if research/addresses.json is missing. Source: Uniswap v4 deployments page.
const BUILTIN: ChainConfig[] = [
  {
    chainId: 1,
    blockTime: 12,
    name: "Ethereum",
    slug: "ethereum",
    poolManager: "0x000000000004444c5dc75cB358380D2e3dE08A90",
    quoter: "0x99bd42B2B22e531f283b7F8a86dFf631EB16A9D1",
    stateView: "0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227",
    forkRpc: "https://eth.drpc.org",
    logsRpc: "https://ethereum-rpc.publicnode.com",
    tipWei: 1_000_000_000n,
    logChunk: 2_000,
    blockscout: "https://eth.blockscout.com",
    mainnet: true,
    local: false,
  },
  {
    chainId: 8453,
    blockTime: 2,
    name: "Base",
    slug: "base",
    poolManager: "0x498581fF718922c3f8e6A244956aF099B2652b2b",
    quoter: "0xE1A6C5803e3c44368b171BD680c7D32dfc92CA47",
    stateView: "0xA3c0c9b65baD0b08107Aa264b0f3dB444b867A71",
    forkRpc: "https://base-rpc.publicnode.com",
    logsRpc: "https://base-rpc.publicnode.com",
    tipWei: 10_000_000n,
    logChunk: 50_000,
    blockscout: "https://base.blockscout.com",
    mainnet: true,
    local: false,
  },
  {
    chainId: 130,
    blockTime: 1,
    name: "Unichain",
    slug: "unichain",
    poolManager: "0x1F98400000000000000000000000000000000004",
    quoter: "0xF885781cB68A0BE66AA2AC7eDa5Fe72Bde7dA907",
    stateView: "0x86e8631A016F9068C3f085fAF484Ee3F5fDee8f2",
    forkRpc: "https://mainnet.unichain.org",
    logsRpc: "https://unichain.gateway.tenderly.co",
    tipWei: 10_000_000n,
    logChunk: 10_000,
    blockscout: "https://unichain.blockscout.com",
    mainnet: true,
    local: false,
  },
  {
    chainId: 1301,
    blockTime: 1,
    name: "Unichain Sepolia",
    slug: "unichain-sepolia",
    poolManager: "0x00B036B58a818B1BC34d502D3fE730Db729e62AC",
    quoter: "0x572B9cDBcd8c2b8F3Fe849B9d250F35284455d7f",
    stateView: "0xc199F1072a74D4e905ABa1A84d9a45E2546B6222",
    forkRpc: "https://sepolia.unichain.org",
    logsRpc: "https://sepolia.unichain.org",
    tipWei: 1_000_000_000n,
    logChunk: 10_000,
    blockscout: "https://unichain-sepolia.blockscout.com",
    mainnet: false,
    local: false,
  },
  {
    chainId: 31337,
    blockTime: 1,
    name: "Local fork (Unichain Sepolia)",
    slug: "local",
    poolManager: "0x00B036B58a818B1BC34d502D3fE730Db729e62AC",
    quoter: "0x572B9cDBcd8c2b8F3Fe849B9d250F35284455d7f",
    stateView: "0xc199F1072a74D4e905ABa1A84d9a45E2546B6222",
    forkRpc: "http://localhost:8545",
    logsRpc: "http://localhost:8545",
    tipWei: 1_000_000_000n,
    logChunk: 50_000,
    mainnet: false,
    local: true,
  },
];

const ALIASES: Record<string, number> = {
  ethereum: 1,
  mainnet: 1,
  eth: 1,
  base: 8453,
  unichain: 130,
  "unichain-sepolia": 1301,
  local: 31337,
  anvil: 31337,
};

let cache: Map<number, ChainConfig> | null = null;

function load(): Map<number, ChainConfig> {
  if (cache) return cache;
  const m = new Map<number, ChainConfig>();
  for (const c of BUILTIN) m.set(c.chainId, { ...c });
  const p = join(REPO_DIR, "research", "addresses.json");
  if (existsSync(p)) {
    try {
      const j = JSON.parse(readFileSync(p, "utf8"));
      for (const [id, v] of Object.entries<any>(j.chains ?? {})) {
        const c = m.get(Number(id));
        if (!c) continue;
        if (v.poolManager) c.poolManager = getAddress(v.poolManager);
        if (v.v4Quoter) c.quoter = getAddress(v.v4Quoter);
        if (v.stateView) c.stateView = getAddress(v.stateView);
        if (v.positionManager) c.positionManager = getAddress(v.positionManager);
        if (v.v4StartBlock) c.v4StartBlock = Number(v.v4StartBlock);
        if (v.rpc?.fork) c.forkRpc = v.rpc.fork;
        if (v.rpc?.logs) c.logsRpc = v.rpc.logs;
        if (Array.isArray(v.rpcs)) {
          const logs = v.rpcs.find((r: any) => r.url === c.logsRpc);
          if (logs?.getLogsMaxBlocks) c.logChunk = Number(logs.getLogsMaxBlocks);
          const arch = v.rpcs.find((r: any) => r.archiveState === true);
          if (arch?.url) c.archiveRpc = arch.url;
        }
      }
    } catch {
      // keep builtins
    }
  }
  for (const c of m.values()) {
    const o = process.env[`SPAR_RPC_${c.chainId}`];
    if (o) {
      c.forkRpc = o;
      c.logsRpc = o;
    }
  }
  cache = m;
  return m;
}

export function chainIds(): number[] {
  return [...load().keys()];
}

export function getChain(idOrName: number | string): ChainConfig {
  const id = typeof idOrName === "number" ? idOrName : ALIASES[idOrName.toLowerCase()] ?? Number(idOrName);
  const c = load().get(id);
  if (!c) throw new Error(`unsupported chain: ${idOrName}`);
  return c;
}

export function publicUrl(): string {
  return (process.env.SPAR_PUBLIC_URL ?? "http://localhost:8787").replace(/\/$/, "");
}

/** Local demo deployment written by contracts/script/demo-local.sh, if present. */
export function localDeployment(): any | null {
  const p = join(REPO_DIR, "contracts", "deployments", "31337.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}
