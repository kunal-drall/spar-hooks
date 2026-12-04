// viem clients for the local demo fork, plus the on-chain GuardedSwap preflight.
import { createPublicClient, createWalletClient, defineChain, http, type PublicClient, type Transport, type Chain } from "viem";
import type { Hex } from "../../specs/report.ts";
import { GRADE_NAMES, GUARD_ERROR_BY_SELECTOR, guardedSwapAbi, verdictRegistryAbi } from "./abis.ts";
import type { PoolKeyJson } from "./engine.ts";

export const DEFAULT_RPC = "http://127.0.0.1:8545";

export function localChain(chainId: number, rpcUrl: string): Chain {
  return defineChain({
    id: chainId,
    name: chainId === 31337 ? "Local fork" : `chain ${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}

/** Refuse to send transactions anywhere but a local node. Reads are fine on any RPC. */
export function assertLocalRpc(rpcUrl: string): void {
  const host = new URL(rpcUrl).hostname;
  if (!["127.0.0.1", "localhost", "0.0.0.0", "::1", "[::1]"].includes(host)) {
    throw new Error(`refusing to send transactions to ${host}: the trader only runs against a local anvil fork`);
  }
}

export function clients(rpcUrl: string, chainId: number) {
  const chain = localChain(chainId, rpcUrl);
  const transport = http(rpcUrl, { timeout: 60_000 });
  const publicClient = createPublicClient({ chain, transport }) as PublicClient<Transport, Chain>;
  const walletClient = createWalletClient({ chain, transport });
  return { chain, publicClient, walletClient };
}

export interface OnchainHopCheck {
  ok: boolean;
  badHop: number | null;
  reason: string | null; // GuardedSwap error name, e.g. "HookNotCleared"
}

export function hopFor(key: PoolKeyJson, zeroForOne: boolean, minAmountOut = 0n) {
  return {
    key: { ...key, fee: key.fee, tickSpacing: key.tickSpacing },
    zeroForOne,
    minAmountOut,
    hookData: "0x" as Hex,
  };
}

/** GuardedSwap.preflight: what the router would refuse, straight from the chain. */
export async function onchainPreflight(
  publicClient: PublicClient<Transport, Chain>,
  guardedSwap: Hex,
  hops: Array<{ poolKey: PoolKeyJson; zeroForOne: boolean }>,
  allowWarn = false,
): Promise<OnchainHopCheck> {
  const [ok, badHop, reason] = await publicClient.readContract({
    address: guardedSwap,
    abi: guardedSwapAbi,
    functionName: "preflight",
    args: [hops.map((h) => hopFor(h.poolKey, h.zeroForOne)), allowWarn],
  });
  return {
    ok,
    badHop: ok ? null : Number(badHop),
    reason: ok ? null : (GUARD_ERROR_BY_SELECTOR[reason.toLowerCase()] ?? reason),
  };
}

export async function onchainVerdict(publicClient: PublicClient<Transport, Chain>, registry: Hex, chainId: number, hook: Hex) {
  const v = await publicClient.readContract({ address: registry, abi: verdictRegistryAbi, functionName: "verdictOf", args: [BigInt(chainId), hook] });
  return { ...v, gradeName: GRADE_NAMES[v.grade] ?? String(v.grade) };
}

export interface OnchainHop {
  ok: boolean;
  reason: string | null;
  verdictGrade: string; // grade in the registry for this hook: NONE | PASS | WARN | FAIL
}

const registryCache = new WeakMap<object, Map<string, Hex>>();

/** One hop, checked the way GuardedSwap will check it at swap time, plus the registry's stored grade. */
export async function onchainHop(
  ctx: { publicClient: PublicClient<Transport, Chain>; guardedSwap: Hex },
  chainId: number,
  hop: { poolKey: PoolKeyJson; zeroForOne: boolean },
  allowWarn = false,
): Promise<OnchainHop> {
  let byGuard = registryCache.get(ctx.publicClient);
  if (!byGuard) registryCache.set(ctx.publicClient, (byGuard = new Map()));
  let registry = byGuard.get(ctx.guardedSwap);
  if (!registry) {
    registry = await ctx.publicClient.readContract({ address: ctx.guardedSwap, abi: guardedSwapAbi, functionName: "registry" });
    byGuard.set(ctx.guardedSwap, registry);
  }
  const [pf, v] = await Promise.all([
    onchainPreflight(ctx.publicClient, ctx.guardedSwap, [hop], allowWarn),
    onchainVerdict(ctx.publicClient, registry, chainId, hop.poolKey.hooks),
  ]);
  return { ok: pf.ok, reason: pf.reason, verdictGrade: v.gradeName };
}
