// Uniswap v4 hook permission flags, read from the low 14 bits of the hook address.
// Bit positions: v4-core src/libraries/Hooks.sol.
import type { Hex, HookFlags } from "../../specs/report.ts";

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;
/** LPFeeLibrary.DYNAMIC_FEE_FLAG: the pool's fee field when a hook may set the fee. */
export const DYNAMIC_FEE = 0x800000;

const BITS = {
  beforeInitialize: 13,
  afterInitialize: 12,
  beforeAddLiquidity: 11,
  afterAddLiquidity: 10,
  beforeRemoveLiquidity: 9,
  afterRemoveLiquidity: 8,
  beforeSwap: 7,
  afterSwap: 6,
  beforeDonate: 5,
  afterDonate: 4,
  beforeSwapReturnsDelta: 3,
  afterSwapReturnsDelta: 2,
  afterAddLiquidityReturnsDelta: 1,
  afterRemoveLiquidityReturnsDelta: 0,
} as const;

export function decodeFlags(hook: string): HookFlags {
  const raw = Number(BigInt(hook) & 0x3fffn);
  const on = (bit: number) => (raw & (1 << bit)) !== 0;
  const f = Object.fromEntries(Object.entries(BITS).map(([k, b]) => [k, on(b)])) as Omit<HookFlags, "raw" | "touchesSwaps">;
  const touchesSwaps = f.beforeSwap || f.afterSwap || f.beforeSwapReturnsDelta || f.afterSwapReturnsDelta;
  return { raw, ...f, touchesSwaps };
}

/** Names of the flags that are set, for compact output. */
export function flagNames(flags: HookFlags): string[] {
  return Object.keys(BITS).filter((k) => flags[k as keyof typeof BITS]);
}

export function isZeroAddress(a: string | undefined | null): boolean {
  return !a || BigInt(a) === 0n;
}

/**
 * Does this hop need a Spar verdict before GuardedSwap will route it?
 * Mirrors IGuardedSwap: a hook needs one if it has a swap-touching flag or the pool uses a dynamic fee.
 */
export function needsVerdict(hook: string, fee: number | undefined): { needed: boolean; why: string } {
  if (isZeroAddress(hook)) return { needed: false, why: "no hook" };
  const flags = decodeFlags(hook);
  const reasons: string[] = [];
  if (flags.beforeSwap) reasons.push("beforeSwap");
  if (flags.afterSwap) reasons.push("afterSwap");
  if (flags.beforeSwapReturnsDelta) reasons.push("beforeSwapReturnsDelta");
  if (flags.afterSwapReturnsDelta) reasons.push("afterSwapReturnsDelta");
  if (fee !== undefined && fee === DYNAMIC_FEE) reasons.push("dynamic fee");
  if (reasons.length === 0) return { needed: false, why: "hook cannot change swap price (no swap flags, static fee)" };
  return { needed: true, why: `hook can change the swap outcome (${reasons.join(", ")})` };
}

export function shortAddr(a: Hex | string): string {
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}
