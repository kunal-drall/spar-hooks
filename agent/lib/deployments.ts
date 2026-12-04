// Loads the local demo deployment written by contracts/script/demo-local.sh (contracts/deployments/<chainId>.json).
// The loader is tolerant about key names so it keeps working while the contracts stream settles the shape:
// it looks for addresses by name fragments and accepts pools as an array or an object.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, isAddress } from "viem";
import type { Hex } from "../../specs/report.ts";
import type { PoolKeyJson } from "./engine.ts";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, "../..");

export interface DeployedPool {
  label: string;
  poolId?: Hex;
  key: PoolKeyJson;
}

export interface Deployments {
  path: string;
  chainId: number;
  poolManager: Hex;
  quoter: Hex;
  router?: Hex; // plain router (PoolSwapTest) used by the naive agent
  guardedSwap?: Hex;
  verdictRegistry?: Hex;
  stateView?: Hex;
  token?: Hex; // SPRT
  tokenSymbol: string;
  /** hook address (lowercase) -> label from the file, e.g. "QuoteLiar" */
  hookLabels: Record<string, string>;
  /** hook address (lowercase) -> kind from the file ("liar" | "honeypot" | "lptrap" | "honest"), when given */
  hookKinds: Record<string, string>;
  /** account allowed to post verdicts on the local registry, when the file names one */
  attester?: Hex;
  pools: DeployedPool[];
  startBlock?: number;
  raw: Record<string, unknown>;
}

export function deploymentCandidates(chainId = 31337): string[] {
  const env = process.env.SPAR_DEPLOYMENTS;
  return [
    ...(env ? [resolve(env)] : []),
    resolve(REPO_ROOT, `contracts/deployments/${chainId}.json`),
    resolve(REPO_ROOT, `agent/devnet/deployments/${chainId}.json`),
  ];
}

export function findDeploymentsFile(chainId = 31337): string | null {
  return deploymentCandidates(chainId).find((p) => existsSync(p)) ?? null;
}

type Flat = Array<{ path: string[]; value: unknown }>;
function flatten(obj: unknown, path: string[] = [], out: Flat = []): Flat {
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj)) flatten(v, [...path, k], out);
  } else {
    out.push({ path, value: obj });
  }
  return out;
}

function findAddr(flat: Flat, ...patterns: RegExp[]): Hex | undefined {
  for (const re of patterns) {
    const hit = flat.find((e) => typeof e.value === "string" && isAddress(e.value) && re.test(e.path.join(".")));
    if (hit) return getAddress(hit.value as string) as Hex;
  }
  return undefined;
}

function toPoolKey(v: Record<string, unknown>): PoolKeyJson | null {
  const k = (v.key ?? v.poolKey ?? v) as Record<string, unknown>;
  if (!k || typeof k !== "object") return null;
  const c0 = k.currency0, c1 = k.currency1, hooks = k.hooks ?? k.hook;
  if (typeof c0 !== "string" || typeof c1 !== "string" || typeof hooks !== "string") return null;
  return {
    currency0: getAddress(c0) as Hex,
    currency1: getAddress(c1) as Hex,
    fee: Number(k.fee),
    tickSpacing: Number(k.tickSpacing),
    hooks: getAddress(hooks) as Hex,
  };
}

export function loadDeployments(chainId = 31337, file?: string): Deployments | null {
  const path = file ?? findDeploymentsFile(chainId);
  if (!path) return null;
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const flat = flatten(raw);

  const hookLabels: Record<string, string> = {};
  for (const e of flat) {
    const p = e.path.join(".");
    if (typeof e.value === "string" && isAddress(e.value) && /hook/i.test(p) && !/pool/i.test(p)) {
      hookLabels[e.value.toLowerCase()] = e.path[e.path.length - 1].replace(/hook$/i, "") || e.path.join(".");
    }
  }

  const pools: DeployedPool[] = [];
  const hookKinds: Record<string, string> = {};
  // contracts/script/DeployDemo.s.sol shape: "hooks": [{ name, kind, address, poolId, poolKey }, ...]
  if (Array.isArray(raw.hooks)) {
    for (const h of raw.hooks as Array<Record<string, unknown>>) {
      const key = h && typeof h === "object" ? toPoolKey(h) : null;
      if (!key) continue;
      const label = String(h.name ?? h.label ?? key.hooks).replace(/Hook$/, "");
      pools.push({ label, poolId: (h.poolId ?? h.id) as Hex | undefined, key });
      hookLabels[key.hooks.toLowerCase()] = label;
      if (typeof h.kind === "string") hookKinds[key.hooks.toLowerCase()] = h.kind;
    }
  }
  const poolsRaw = raw.pools;
  const entries: Array<[string, unknown]> = Array.isArray(poolsRaw)
    ? poolsRaw.map((p, i) => [String((p as Record<string, unknown>)?.name ?? (p as Record<string, unknown>)?.label ?? i), p])
    : poolsRaw && typeof poolsRaw === "object"
      ? Object.entries(poolsRaw)
      : [];
  for (const [name, p] of entries) {
    if (!p || typeof p !== "object") continue;
    const key = toPoolKey(p as Record<string, unknown>);
    if (!key) continue;
    const pr = p as Record<string, unknown>;
    pools.push({ label: String(pr.label ?? pr.name ?? name), poolId: (pr.poolId ?? pr.id) as Hex | undefined, key });
    if (!hookLabels[key.hooks.toLowerCase()]) hookLabels[key.hooks.toLowerCase()] = String(pr.label ?? pr.name ?? name);
  }

  const token =
    findAddr(flat, /(^|\.)sprt$/i, /tokens?\.sprt/i, /sprt/i, /token1?$/i, /token/i) ??
    pools.find((p) => BigInt(p.key.currency0) === 0n)?.key.currency1;

  const poolManager = findAddr(flat, /pool_?manager$/i, /poolmanager/i, /manager$/i);
  const quoter = findAddr(flat, /v4_?quoter/i, /quoter$/i, /quoter/i);
  if (!poolManager || !quoter) throw new Error(`${path}: need at least poolManager and quoter addresses`);

  return {
    path,
    chainId: Number(raw.chainId ?? chainId),
    poolManager,
    quoter,
    router: findAddr(flat, /naive_?router/i, /pool_?swap_?test$/i, /swap_?router/i, /(^|\.)router$/i),
    guardedSwap: findAddr(flat, /guarded_?swap/i, /guard/i),
    verdictRegistry: findAddr(flat, /verdict_?registry/i, /registry/i),
    stateView: findAddr(flat, /state_?view/i),
    token,
    tokenSymbol: typeof raw.tokenSymbol === "string" ? raw.tokenSymbol : "SPRT",
    hookLabels,
    hookKinds,
    attester: typeof raw.attester === "string" && isAddress(raw.attester) ? (getAddress(raw.attester) as Hex) : undefined,
    pools,
    startBlock: raw.startBlock !== undefined ? Number(raw.startBlock) : raw.deployBlock !== undefined ? Number(raw.deployBlock) : undefined,
    raw,
  };
}
