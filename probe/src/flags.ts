// Hook permission flags are encoded in the low 14 bits of the hook address (v4-core Hooks.sol).
import type { Hex, HookFlags } from "../../specs/report.ts";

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

export function hookFlags(hook: Hex): HookFlags {
  const raw = Number(BigInt(hook) & 0x3fffn);
  const f = Object.fromEntries(
    Object.entries(BITS).map(([k, bit]) => [k, (raw & (1 << bit)) !== 0]),
  ) as Record<keyof typeof BITS, boolean>;
  return {
    raw,
    ...f,
    touchesSwaps: f.beforeSwap || f.afterSwap || f.beforeSwapReturnsDelta || f.afterSwapReturnsDelta,
  };
}

export function flagNames(flags: HookFlags): string[] {
  return (Object.keys(BITS) as (keyof typeof BITS)[]).filter((k) => flags[k]);
}
