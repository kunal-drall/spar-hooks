// On-chain side of the trading agent: discover pools, quote them, swap naively or through GuardedSwap.
// Local anvil only (assertLocalRpc): this never sends a transaction to a public network.
import { BaseError, ContractFunctionRevertedError, createTestClient, formatUnits, http, parseEther, type Chain, type PublicClient, type Transport, type WalletClient } from "viem";
import type { Hex } from "../../specs/report.ts";
import { erc20Abi, guardedSwapAbi, GRADE_NAMES, poolManagerAbi, poolSwapTestAbi, v4QuoterAbi } from "../lib/abis.ts";
import { assertLocalRpc, clients, DEFAULT_RPC, hopFor } from "../lib/chain.ts";
import { loadDeployments, type Deployments } from "../lib/deployments.ts";
import { EngineClient } from "../lib/engine.ts";
import { DYNAMIC_FEE, shortAddr } from "../lib/flags.ts";
import type { PoolKeyJson } from "../lib/engine.ts";
import * as ui from "./ui.ts";

export const ETH = "0x0000000000000000000000000000000000000000" as Hex;
const MIN_SQRT_PRICE_PLUS_1 = 4295128740n;
/** Explicit gas limit for swaps. Also lets a refused GuardedSwap call be mined, so the revert is on-chain. */
const SWAP_GAS = 1_000_000n;
const MAX_SQRT_PRICE_MINUS_1 = 1461446703485210103287273052203988822378723970341n;

export interface Pool {
  letter: string;
  label: string; // role from the deployment file, e.g. "quoteLiar"
  poolId?: Hex;
  key: PoolKeyJson;
}

export interface Quote {
  pool: Pool;
  amountOut: bigint | null;
  error?: string;
}

export interface SwapResult {
  hash: Hex;
  block: bigint;
  received: bigint;
  status: "success" | "reverted";
}

export interface Market {
  dep: Deployments;
  rpcUrl: string;
  chainId: number;
  publicClient: PublicClient<Transport, Chain>;
  walletClient: WalletClient;
  chain: Chain;
  token: Hex;
  symbol: string;
  decimals: number;
  naive: Hex;
  spar: Hex;
  snapshot: () => Promise<Hex>;
  revert: (id: Hex) => Promise<void>;
}

export async function openMarket(opts: { rpcUrl?: string; chainId?: number } = {}): Promise<Market> {
  const chainId = opts.chainId ?? 31337;
  const dep = loadDeployments(chainId);
  if (!dep) {
    throw new Error(
      "no local deployment found. Start the demo fork (contracts/script/demo-local.sh) or the agent devnet " +
        "(see agent/README.md), or point SPAR_DEPLOYMENTS at a deployments JSON.",
    );
  }
  const rpcUrl = opts.rpcUrl ?? process.env.SPAR_RPC_URL ?? (typeof dep.raw.rpcUrl === "string" ? dep.raw.rpcUrl : DEFAULT_RPC);
  assertLocalRpc(rpcUrl);
  const { publicClient, walletClient, chain } = clients(rpcUrl, dep.chainId);
  const live = await publicClient.getChainId();
  if (live !== dep.chainId) throw new Error(`RPC ${rpcUrl} is chain ${live}, deployment file says ${dep.chainId}`);
  if (!dep.token) throw new Error(`${dep.path}: no SPRT token address`);
  const [symbol, decimals] = await Promise.all([
    publicClient.readContract({ address: dep.token, abi: erc20Abi, functionName: "symbol" }).catch(() => dep.tokenSymbol),
    publicClient.readContract({ address: dep.token, abi: erc20Abi, functionName: "decimals" }).catch(() => 18),
  ]);
  const accounts = await walletClient.getAddresses();
  // Not #0 (the demo deployer: the honeypot and LP trap let it through) and not #1 (the demo attester).
  const naive = (process.env.NAIVE_ADDRESS as Hex | undefined) ?? accounts[3];
  const spar = (process.env.SPAR_ADDRESS as Hex | undefined) ?? accounts[2];
  if (!naive || !spar) throw new Error("need two unlocked accounts on the local node (anvil provides them)");
  const testClient = createTestClient({ chain, mode: "anvil", transport: http(rpcUrl) });
  return {
    dep,
    rpcUrl,
    chainId: dep.chainId,
    publicClient,
    walletClient,
    chain,
    token: dep.token,
    symbol,
    decimals: Number(decimals),
    naive,
    spar,
    snapshot: () => testClient.snapshot(),
    revert: async (id) => {
      await testClient.revert({ id });
    },
  };
}

/** ETH/token pools: from the deployment file, else from PoolManager Initialize events. */
export async function discoverPools(m: Market): Promise<Pool[]> {
  let found: Array<{ label: string; poolId?: Hex; key: PoolKeyJson }> = m.dep.pools.filter(
    (p) => BigInt(p.key.currency0) === 0n && p.key.currency1.toLowerCase() === m.token.toLowerCase(),
  );
  if (!found.length) {
    const logs = await m.publicClient.getLogs({
      address: m.dep.poolManager,
      event: poolManagerAbi.find((x) => x.type === "event" && x.name === "Initialize")!,
      args: { currency0: ETH, currency1: m.token },
      fromBlock: BigInt(m.dep.startBlock ?? 0),
      toBlock: "latest",
    });
    found = logs.map((l) => {
      const a = l.args as { id: Hex; currency0: Hex; currency1: Hex; fee: number; tickSpacing: number; hooks: Hex };
      return {
        label: m.dep.hookLabels[a.hooks.toLowerCase()] ?? "",
        poolId: a.id,
        key: { currency0: a.currency0, currency1: a.currency1, fee: Number(a.fee), tickSpacing: Number(a.tickSpacing), hooks: a.hooks },
      };
    });
  }
  return found.map((p, i) => ({ ...p, letter: String.fromCharCode(65 + i), label: p.label || m.dep.hookLabels[p.key.hooks.toLowerCase()] || "" }));
}

/** The V4Quoter, called the way routers call it (eth_call, gas price 0). */
export async function quote(m: Market, pool: Pool, amountIn: bigint): Promise<Quote> {
  try {
    const { result } = await m.publicClient.simulateContract({
      address: m.dep.quoter,
      abi: v4QuoterAbi,
      functionName: "quoteExactInputSingle",
      args: [{ poolKey: pool.key, zeroForOne: true, exactAmount: amountIn, hookData: "0x" }],
    });
    return { pool, amountOut: result[0] };
  } catch (e) {
    return { pool, amountOut: null, error: (e as BaseError).shortMessage ?? (e as Error).message };
  }
}

async function balance(m: Market, who: Hex): Promise<bigint> {
  return m.publicClient.readContract({ address: m.token, abi: erc20Abi, functionName: "balanceOf", args: [who] });
}

async function settle(m: Market, who: Hex, before: bigint, hash: Hex): Promise<SwapResult> {
  const r = await m.publicClient.waitForTransactionReceipt({ hash });
  return { hash, block: r.blockNumber, status: r.status, received: (await balance(m, who)) - before };
}

/** Naive path: a plain router with no hook checks and no min-out (v4-core PoolSwapTest). */
export async function swapPlain(m: Market, pool: Pool, amountIn: bigint, who = m.naive): Promise<SwapResult> {
  if (!m.dep.router) throw new Error(`${m.dep.path}: no plain router (PoolSwapTest) address`);
  const before = await balance(m, who);
  const hash = await m.walletClient.writeContract({
    address: m.dep.router,
    abi: poolSwapTestAbi,
    functionName: "swap",
    args: [
      pool.key,
      { zeroForOne: true, amountSpecified: -amountIn, sqrtPriceLimitX96: MIN_SQRT_PRICE_PLUS_1 },
      { takeClaims: false, settleUsingBurn: false },
      "0x",
    ],
    value: amountIn,
    account: who,
    chain: m.chain,
    gas: SWAP_GAS, // don't trust eth_estimateGas here: it runs at gas price 0, which is exactly what a liar hook keys on
  });
  const r = await settle(m, who, before, hash);
  if (r.status !== "success") throw new Error(`plain swap ${hash} reverted`);
  return r;
}

export interface GuardRevert {
  errorName: string;
  args: readonly unknown[];
  pretty: string;
}

export function decodeGuardError(e: unknown): GuardRevert | null {
  if (e instanceof BaseError) {
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (rev?.data?.errorName) {
      const args = rev.data.args ?? [];
      return { errorName: rev.data.errorName, args, pretty: prettyGuardError(rev.data.errorName, args) };
    }
  }
  return null;
}

export function prettyGuardError(name: string, args: readonly unknown[]): string {
  if (name === "HookNotCleared") {
    const [hop, hook, grade] = args as [bigint, Hex, number];
    return `HookNotCleared(hop ${hop}, ${shortAddr(hook)}, grade ${GRADE_NAMES[Number(grade)] ?? grade})`;
  }
  if (name === "HookCodeChanged") {
    const [hop, hook] = args as [bigint, Hex];
    return `HookCodeChanged(hop ${hop}, ${shortAddr(hook)})`;
  }
  return `${name}(${args.map(String).join(", ")})`;
}

function guardArgs(m: Market, pool: Pool, amountIn: bigint, minOut: bigint, who: Hex, deadline: bigint, allowWarn: boolean) {
  return [[hopFor(pool.key, true, minOut)], ETH, amountIn, minOut, who, deadline, allowWarn] as const;
}

/** Spar path: GuardedSwap.swapExactIn, which re-checks the hook's verdict on-chain and enforces min-out per hop. */
export async function swapGuarded(
  m: Market,
  pool: Pool,
  amountIn: bigint,
  minOut: bigint,
  { who = m.spar, allowWarn = false, forceSend = false }: { who?: Hex; allowWarn?: boolean; forceSend?: boolean } = {},
): Promise<SwapResult & { revert?: GuardRevert | null }> {
  if (!m.dep.guardedSwap) throw new Error(`${m.dep.path}: no GuardedSwap address`);
  const block = await m.publicClient.getBlock();
  const args = guardArgs(m, pool, amountIn, minOut, who, block.timestamp + 600n, allowWarn);
  let revert: GuardRevert | null = null;
  try {
    await m.publicClient.simulateContract({ address: m.dep.guardedSwap, abi: guardedSwapAbi, functionName: "swapExactIn", args, value: amountIn, account: who });
  } catch (e) {
    revert = decodeGuardError(e) ?? { errorName: "unknown", args: [], pretty: (e as BaseError).shortMessage ?? String(e) };
    if (!forceSend) throw Object.assign(new Error(`GuardedSwap would revert: ${revert.pretty}`), { revert });
  }
  const before = await balance(m, who);
  // With an explicit gas limit the node mines the transaction even when it reverts, so the refusal is on-chain.
  // (Explicit gas also sidesteps eth_estimateGas, which runs at gas price 0: the signal a liar hook keys on.)
  const hash = await m.walletClient.writeContract({
    address: m.dep.guardedSwap,
    abi: guardedSwapAbi,
    functionName: "swapExactIn",
    args,
    value: amountIn,
    account: who,
    chain: m.chain,
    gas: SWAP_GAS,
  });
  return { ...(await settle(m, who, before, hash)), revert };
}

export function poolName(p: Pool): string {
  return `${ui.bold(p.letter)} ${shortAddr(p.key.hooks)}${p.label ? ui.dim(` ${p.label}`) : ""}`;
}

/** What a Spar agent (deterministic or LLM) did: the pool it chose, its quote there, and the fill. */
export interface SparOutcome {
  pool: Pool;
  quoted: bigint;
  result: SwapResult;
}

export function fmt(m: Market, x: bigint | null, digits = 4): string {
  if (x === null) return "—";
  const s = formatUnits(x, m.decimals);
  const [i, f = ""] = s.split(".");
  return `${Number(i).toLocaleString("en-US")}.${(f + "0".repeat(digits)).slice(0, digits)}`;
}

export function gapBps(quoted: bigint, got: bigint): number {
  if (quoted === 0n) return 0;
  return Number(((quoted - got) * 10_000n) / quoted);
}

export function feeLabel(fee: number): string {
  return fee === DYNAMIC_FEE ? "dynamic" : `${(fee / 10_000).toFixed(2)}%`;
}

export const parseAmount = (s: string) => parseEther(s);

export function pickEngine(): EngineClient {
  return new EngineClient(process.env.SPAR_ENGINE_URL ?? "http://localhost:8787");
}

export { MAX_SQRT_PRICE_MINUS_1 };
