// Spar report format, v1. Source of truth for engine, web and agent.
// Prose explanation: specs/report.md

export type Hex = `0x${string}`;

export type CheckStatus = "pass" | "warn" | "fail" | "skip" | "error";
export type Grade = "PASS" | "WARN" | "FAIL";

/** Bit positions for VerdictRegistry.Verdict.failedChecks (a check that is "fail" or "warn" sets its bit). */
export const CHECK_BITS = {
  quote_vs_trade: 0,
  env_gas_price: 1,
  env_sender: 2,
  env_origin: 3,
  env_coinbase: 4,
  env_gas_limit: 5,
  round_trip: 6,
  lp_exit: 7,
  swap_reverts: 8,
  custom_calldata: 9,
  upgradeable_proxy: 10,
  unverified_source: 11,
} as const;

export type CheckId = keyof typeof CHECK_BITS;

export interface HookFlags {
  /** Low 14 bits of the hook address. */
  raw: number;
  beforeInitialize: boolean;
  afterInitialize: boolean;
  beforeAddLiquidity: boolean;
  afterAddLiquidity: boolean;
  beforeRemoveLiquidity: boolean;
  afterRemoveLiquidity: boolean;
  beforeSwap: boolean;
  afterSwap: boolean;
  beforeDonate: boolean;
  afterDonate: boolean;
  beforeSwapReturnsDelta: boolean;
  afterSwapReturnsDelta: boolean;
  afterAddLiquidityReturnsDelta: boolean;
  afterRemoveLiquidityReturnsDelta: boolean;
  /** True if any flag lets the hook change a swap's price or outcome. */
  touchesSwaps: boolean;
}

export interface PoolRef {
  poolId: Hex;
  currency0: Hex; // 0x000...000 for native ETH
  currency1: Hex;
  symbol0?: string;
  symbol1?: string;
  decimals0?: number;
  decimals1?: number;
  fee: number; // 0x800000 = dynamic fee
  tickSpacing: number;
  hooks: Hex;
  liquidity?: string; // uint128 as decimal string
}

/** One execution of the swap under a given environment. Amounts are decimal strings of raw token units. */
export interface Run {
  /** e.g. "quote", "trade", "trade:gasPrice=0", "trade:sender=quoter", "trade:origin=0x0" */
  name: string;
  kind: "quote" | "trade";
  env: {
    sender: Hex; // what the hook sees as `sender` (the PoolManager's locker)
    origin: Hex; // tx.origin
    gasPrice: string; // wei
    coinbase?: Hex;
    gasLimit?: string;
  };
  zeroForOne: boolean;
  amountIn: string;
  amountOut: string | null; // null if it reverted
  reverted: boolean;
  revertReason?: string;
  /** (quoteOut - amountOut) * 10000 / quoteOut against the matching quote; negative means better than quoted. */
  gapBps: number | null;
}

export interface Check {
  id: CheckId;
  status: CheckStatus;
  /** One line a human can read, e.g. "Charges 18% unless the caller is the V4Quoter". */
  title: string;
  detail?: string;
  gapBps?: number;
  /** Names of the Runs that prove this check. */
  runs?: string[];
  data?: Record<string, unknown>;
}

/** Uniswap's published routing criteria, as far as Spar can test them. */
export interface AllowlistCriteria {
  onMainnet: boolean | null;
  verifiedSource: boolean | null;
  noUpgradeableProxy: boolean | null;
  notExtractive: boolean | null; // Spar's behavioural verdict
  noCustomCalldata: boolean | null;
}

export interface Signature {
  attester: Hex;
  /** EIP-712 signature over the Verdict struct (see IVerdictRegistry). */
  signature: Hex;
  reportHash: Hex; // keccak256 of the canonical JSON of the report with `signature` removed
}

export interface Report {
  spec: "spar.report/v1";
  id: string; // `${chainId}:${hook.toLowerCase()}:${forkBlock}`
  chainId: number;
  chainName: string;
  hook: Hex;
  codehash: Hex;
  forkBlock: number;
  probedAt: string; // ISO 8601
  durationMs: number;
  flags: HookFlags;
  pool: PoolRef | null; // the pool probed; null if the hook has no pool yet
  otherPools?: number; // more pools using this hook that were not probed
  runs: Run[];
  checks: Check[];
  grade: Grade;
  /** Worst gap across all trade runs, bps. */
  maxGapBps: number;
  failedChecks: number; // bitmask per CHECK_BITS
  /** One sentence verdict for humans. */
  summary: string;
  criteria: AllowlistCriteria;
  engine: { version: string; mode: "fork" | "local" };
  onchain?: {
    registry: Hex;
    registryChainId: number;
    txHash?: Hex;
  };
  signature?: Signature;
}

/** Live progress events for the web UI (SSE `step` events). */
export interface ProbeStep {
  id:
    | "resolve"
    | "fork"
    | "flags"
    | "static"
    | "quote"
    | "trade"
    | "variants"
    | "round_trip"
    | "lp_exit"
    | "grade"
    | "sign";
  status: "pending" | "running" | "done" | "error" | "skip";
  label: string;
  detail?: string;
}

export interface ProbeJob {
  id: string;
  status: "queued" | "running" | "done" | "error";
  chainId: number;
  hook: Hex;
  steps: ProbeStep[];
  report?: Report;
  error?: string;
}
