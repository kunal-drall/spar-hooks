// One probe end to end: resolve pool, run the fork harness, static checks, grade, sign, store. Emits step events.
import { getAddress, parseAbi, type Hex } from "viem";
import type { PoolRef, ProbeStep, Report, Run } from "../../specs/report.ts";
import { ENGINE_VERSION, getChain, type ChainConfig } from "./config.ts";
import { decodeDecimals, decodeSymbol } from "./errors.ts";
import { flagNames, hookFlags } from "./flags.ts";
import { grade, pct, toRun } from "./grade.ts";
import { newDisguise, redact, runHarness, type HarnessOutput, type HarnessRun } from "./harness.ts";
import { pickTrade, resolvePool, rpcClient } from "./resolve.ts";
import { localRegistry, postSigned, signReport } from "./sign.ts";
import { checkVerified, codeFacts } from "./static.ts";
import { warmFork } from "./accel.ts";
import { saveReport } from "./store.ts";

export interface ProbeRequest {
  chainId: number;
  hook?: Hex;
  poolId?: Hex;
  /** In-memory mode: deploy this bait (LocalBaits.sol) on a fresh PoolManager. No chain needed. */
  localHook?: string;
  rpc?: string;
  amountIn?: bigint;
  zeroForOne?: boolean;
  /** Sign with the attester key when a registry is known (default true). */
  sign?: boolean;
  /** Relay the signed verdict to the local registry (default: true for chain 31337). */
  post?: boolean;
  /** Pause between replayed step events so a UI can animate (ms). */
  replayDelayMs?: number;
  /** Save to probe/data/reports (default true, except in-memory mode). */
  save?: boolean;
}

export type ProbeEvent =
  | { type: "step"; step: ProbeStep }
  | { type: "run"; run: Run }
  | { type: "done"; report: Report }
  | { type: "error"; message: string };

export const STEP_LABELS: Record<ProbeStep["id"], string> = {
  resolve: "Find the hook's pool",
  fork: "Fork the chain",
  flags: "Read hook permissions",
  static: "Static checks",
  quote: "Quote through the V4Quoter",
  trade: "Execute the same swap for real",
  variants: "Vary what the hook can see",
  round_trip: "Buy, then sell back",
  lp_exit: "Add, then remove liquidity",
  grade: "Grade",
  sign: "Sign the verdict",
};

export function initialSteps(): ProbeStep[] {
  return (Object.keys(STEP_LABELS) as ProbeStep["id"][]).map((id) => ({ id, status: "pending", label: STEP_LABELS[id] }));
}

const ERC20 = parseAbi(["function symbol() view returns (string)", "function decimals() view returns (uint8)"]);
async function tokenMeta(chain: ChainConfig, c0: Hex, c1: Hex) {
  const pub = rpcClient(chain.forkRpc);
  const one = async (t: Hex): Promise<[string | undefined, number | undefined]> =>
    BigInt(t) === 0n
      ? ["ETH", 18]
      : Promise.all([
          pub.readContract({ address: t, abi: ERC20, functionName: "symbol" }).catch(() => undefined),
          pub.readContract({ address: t, abi: ERC20, functionName: "decimals" }).catch(() => undefined),
        ]);
  const [[symbol0, decimals0], [symbol1, decimals1]] = await Promise.all([one(c0), one(c1)]);
  return { symbol0, symbol1, decimals0, decimals1 };
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function probe(req: ProbeRequest, emit: (e: ProbeEvent) => void = () => {}): Promise<Report> {
  const t0 = Date.now();
  const step = (id: ProbeStep["id"], status: ProbeStep["status"], detail?: string) =>
    emit({ type: "step", step: { id, status, label: STEP_LABELS[id], ...(detail ? { detail } : {}) } });

  let h: HarnessOutput;
  let chain: ChainConfig;
  let otherPools = 0;
  let verifiedP: Promise<{ verified: boolean | null; by?: string }>;

  // Runs stream out of the harness as they complete; emit them and advance the steps live.
  const emitted = new Set<string>();
  let liveQuote: HarnessRun | undefined;
  let liveSellQuote: HarnessRun | undefined;
  let variantCount = 0;
  const onRun = (r: HarnessRun) => {
    if (r.name === "quote") liveQuote = r;
    if (r.name === "round_trip:sell_quote") liveSellQuote = r;
    const run = toRun(r, liveQuote, liveSellQuote);
    if (r.name === "quote") step("quote", "running");
    if (r.name === "trade") step("trade", "running");
    emit({ type: "run", run });
    emitted.add(r.name);
    if (r.name === "quote") step("quote", r.ok ? "done" : "error", r.ok ? `Quoted ${r.amountOut} out for ${r.amountIn} in` : `Quote reverted: ${run.revertReason}`);
    else if (r.name === "trade") {
      step("trade", r.ok ? "done" : "error", r.ok ? `Got ${r.amountOut}${run.gapBps != null ? ` (gap ${run.gapBps} bps)` : ""}` : `Trade reverted: ${run.revertReason}`);
      step("variants", "running");
    } else if (r.name.startsWith("trade:")) {
      variantCount++;
      step("variants", "running", `${variantCount} variants so far`);
    } else if (r.name === "round_trip:buy") {
      step("variants", "done", `${variantCount} variants`);
      step("round_trip", "running");
    }
  };

  if (req.localHook) {
    chain = { ...getChain(31337), name: "Local (in-memory)", local: true, mainnet: false };
    step("resolve", "done", `In-memory pool for bait ${req.localHook}`);
    step("fork", "running", "Deploying a fresh PoolManager, V4Quoter and the bait hook");
    verifiedP = Promise.resolve({ verified: null, by: "In-memory chain: no public verifier" });
    h = await runHarness({ mode: "local", localHook: req.localHook, amountIn: req.amountIn, tipWei: chain.tipWei }, undefined, onRun);
    step("flags", "done", flagNames(hookFlags(h.hook)).join(", "));
  } else {
    if (!req.hook) throw new Error("hook is required");
    chain = getChain(req.chainId);
    if (req.rpc) chain = { ...chain, forkRpc: req.rpc, logsRpc: req.rpc };
    const hook = getAddress(req.hook);
    const flags = hookFlags(hook);
    step("flags", "done", flagNames(flags).join(", ") || "no hook permissions");

    step("resolve", "running", req.poolId ? `Pool ${short(req.poolId)}` : "Looking for the hook's pools");
    const pool = await resolvePool(chain, hook, req.poolId, { onProgress: (d) => step("resolve", "running", d) });
    if (!pool) throw new Error(`No initialized pool found for ${hook} on ${chain.name}. Pass a poolId.`);
    otherPools = pool.otherPools;
    step("resolve", "done", `Pool ${short(pool.poolId)} via ${pool.source}${otherPools ? ` (${otherPools} more not probed)` : ""}`);

    verifiedP = checkVerified(chain, hook);
    step("static", "running", "Proxy slots, bytecode, verified source");

    const pub = rpcClient(chain.forkRpc);
    const latest = await pub.getBlockNumber();
    const forkBlock = chain.local ? latest : latest - 2n;
    const meta = await tokenMeta(chain, pool.key.currency0, pool.key.currency1);
    let zeroForOne = req.zeroForOne ?? true;
    let amountIn = req.amountIn;
    let expectedOut: bigint | undefined;
    if (amountIn === undefined) {
      step("resolve", "done", `Pool ${short(pool.poolId)} ${meta.symbol0 ?? "?"}/${meta.symbol1 ?? "?"}; sizing the probe trade`);
      const pick = await pickTrade(chain, pool, meta, chain.local ? undefined : forkBlock);
      if (req.zeroForOne === undefined) zeroForOne = pick.zeroForOne;
      amountIn = pick.amountIn;
      expectedOut = pick.quoted ?? undefined;
    }
    const disguise = newDisguise();
    step("fork", "running", `Forking ${chain.name} at block ${forkBlock}`);
    try {
      h = await runHarness({
        mode: "fork",
        rpc: chain.forkRpc,
        // The shared local fork can be reverted by other tools; fork its head instead of pinning a block.
        forkBlock: chain.local ? undefined : Number(forkBlock),
        poolManager: chain.poolManager,
        quoter: chain.quoter,
        key: pool.key,
        amountIn,
        tipWei: chain.tipWei,
        blockTime: chain.blockTime,
        zeroForOne,
        disguise,
        prepare: () => warmFork(chain, forkBlock, pool.key, zeroForOne, amountIn!, (m) => step("fork", "running", m), disguise, expectedOut),
      }, undefined, onRun);
    } catch (e: any) {
      step("fork", "error", redact(String(e?.message ?? e)).split("\n")[0]);
      throw e;
    }
  }
  if (h.error) {
    step("fork", "error", h.error);
    throw new Error(h.error);
  }
  step("fork", "done", `${h.runs?.length ?? 0} runs from one snapshot at block ${h.block}`);

  const verified = await verifiedP;
  const facts = { ...codeFacts(h), verified: verified.verified, verifiedBy: verified.by };
  const g = grade(h, facts, { mainnet: chain.mainnet });
  step(
    "static",
    "done",
    [facts.proxy.kind ? `upgradeable (${facts.proxy.kind})` : "not upgradeable", verified.verified === true ? `verified (${verified.by})` : verified.verified === false ? "no verified source" : "source not checked"].join(", "),
  );

  // Emit any run the live stream missed, then settle each phase with its graded detail.
  const delay = req.replayDelayMs ?? 0;
  for (const r of g.runs) {
    if (emitted.has(r.name)) continue;
    if (delay) await sleep(Math.min(delay, 80));
    emit({ type: "run", run: r });
  }
  const runsByName = new Map(g.runs.map((r) => [r.name, r]));
  const quote = runsByName.get("quote");
  const trade = runsByName.get("trade");
  step("quote", quote?.reverted ? "error" : "done", quote?.reverted ? `Quote reverted: ${quote.revertReason}` : `Quoted ${quote?.amountOut} out for ${quote?.amountIn} in`);
  step("trade", trade?.reverted ? "error" : "done", trade?.reverted ? `Trade reverted: ${trade.revertReason}` : `Got ${trade?.amountOut}${trade?.gapBps != null ? ` (gap ${trade.gapBps} bps)` : ""}`);
  const variants = g.runs.filter((r) => r.name.startsWith("trade:"));
  const loud = g.checks.filter((c) => (c.id.startsWith("env_") || c.id === "quote_vs_trade") && (c.status === "fail" || c.status === "warn"));
  step("variants", "done", `${variants.length} variants${loud.length ? `; ${loud.map((c) => c.title).join("; ")}` : ", no change"}`);
  const rt = g.checks.find((c) => c.id === "round_trip")!;
  step("round_trip", rt.status === "skip" ? "skip" : rt.status === "fail" ? "error" : "done", rt.title);
  const lp = g.checks.find((c) => c.id === "lp_exit")!;
  step("lp_exit", "running");
  if (delay) await sleep(delay);
  step("lp_exit", lp.status === "skip" ? "skip" : lp.status === "fail" ? "error" : "done", lp.title);
  step("grade", "done", `${g.grade}: ${g.summary}`);

  const t0k = h.token0;
  const t1k = h.token1;
  const poolRef: PoolRef = {
    poolId: h.poolId,
    currency0: h.key.currency0,
    currency1: h.key.currency1,
    symbol0: t0k.native ? "ETH" : decodeSymbol(t0k.symbolRaw),
    symbol1: t1k.native ? "ETH" : decodeSymbol(t1k.symbolRaw),
    decimals0: t0k.native ? 18 : decodeDecimals(t0k.decimalsRaw),
    decimals1: t1k.native ? 18 : decodeDecimals(t1k.decimalsRaw),
    fee: h.key.fee,
    tickSpacing: h.key.tickSpacing,
    hooks: h.key.hooks,
    liquidity: h.liquidity,
  };
  const hook = getAddress(h.hook);
  const report: Report = {
    spec: "spar.report/v1",
    id: `${h.chainId}:${hook.toLowerCase()}:${h.block}`,
    chainId: h.chainId,
    chainName: chain.name,
    hook,
    codehash: h.codehash,
    forkBlock: h.block,
    probedAt: new Date().toISOString(),
    durationMs: 0,
    flags: hookFlags(hook),
    pool: poolRef,
    otherPools,
    runs: g.runs,
    checks: g.checks,
    grade: g.grade,
    maxGapBps: g.maxGapBps,
    failedChecks: g.failedChecks,
    summary: g.summary,
    criteria: g.criteria,
    engine: { version: ENGINE_VERSION, mode: req.localHook ? "local" : "fork" },
  };
  report.durationMs = Date.now() - t0;

  const reg = req.localHook ? null : localRegistry();
  if (reg && req.sign !== false) {
    step("sign", "running");
    try {
      await signReport(report, reg);
      const post = req.post ?? report.chainId === 31337;
      if (post) {
        const tx = await postSigned(report, reg);
        step("sign", "done", `Signed by ${short(report.signature!.attester)}; posted to VerdictRegistry (tx ${short(tx)})`);
      } else {
        step("sign", "done", `Signed by ${short(report.signature!.attester)}`);
      }
    } catch (e: any) {
      step("sign", "error", String(e?.shortMessage ?? e?.message ?? e).split("\n")[0]);
    }
  } else {
    step("sign", "skip", req.localHook ? "In-memory probe: nothing to post" : "No VerdictRegistry deployment found");
  }

  if (req.save ?? !req.localHook) saveReport(report);
  emit({ type: "done", report });
  return report;
}

export function describe(r: Report): string {
  const lines = [
    `${r.grade}  ${r.hook} on ${r.chainName} (block ${r.forkBlock}, ${(r.durationMs / 1000).toFixed(1)}s)`,
    `  ${r.summary}`,
    r.pool ? `  pool ${r.pool.poolId} ${r.pool.symbol0 ?? short(r.pool.currency0)}/${r.pool.symbol1 ?? short(r.pool.currency1)} fee ${r.pool.fee} ts ${r.pool.tickSpacing}` : "  no pool",
    `  max gap ${r.maxGapBps} bps (${pct(r.maxGapBps)}), failedChecks 0x${r.failedChecks.toString(16)}`,
  ];
  for (const c of r.checks) lines.push(`  ${c.status.toUpperCase().padEnd(5)} ${c.id.padEnd(18)} ${c.title}${c.gapBps !== undefined ? ` [${c.gapBps} bps]` : ""}${c.detail ? ` — ${c.detail}` : ""}`);
  if (r.signature) lines.push(`  signed by ${r.signature.attester}, reportHash ${r.signature.reportHash}`);
  if (r.onchain?.txHash) lines.push(`  posted to ${r.onchain.registry} (tx ${r.onchain.txHash})`);
  return lines.join("\n");
}
