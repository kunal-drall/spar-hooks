// The three Spar agent tools. Shared by the MCP server (mcp/server.ts) and the LLM trader (trader/llm.ts).
// Output is compact on purpose: an agent needs a decision and the one line of evidence, not the whole report.
import type { Chain, PublicClient, Transport } from "viem";
import type { Check, Grade, Hex, Report } from "../../specs/report.ts";
import { onchainHop, type OnchainHop } from "./chain.ts";
import { EngineClient, EngineError, normalizeGrade, type PoolKeyJson, type PreflightHopOut } from "./engine.ts";
import { decodeFlags, flagNames, isZeroAddress, needsVerdict } from "./flags.ts";

export type Action = "ROUTE_OK" | "ASK_USER" | "DO_NOT_ROUTE" | "UNVERIFIED";

export const WEB_URL = (process.env.SPAR_WEB_URL ?? "http://localhost:5173").replace(/\/$/, "");

export function reportUrl(chainId: number, hook: string): string {
  return `${WEB_URL}/report/${chainId}/${hook.toLowerCase()}`;
}

export function actionFor(grade: Grade | null): Action {
  if (grade === "PASS") return "ROUTE_OK";
  if (grade === "WARN") return "ASK_USER";
  if (grade === "FAIL") return "DO_NOT_ROUTE";
  return "UNVERIFIED";
}

const ADVICE: Record<Action, string> = {
  ROUTE_OK: "Cleared. Route through this hook, and execute through GuardedSwap so the check is enforced on-chain.",
  ASK_USER: "Warnings only. Route through this hook only if the user explicitly accepts the warnings (GuardedSwap allowWarn=true).",
  DO_NOT_ROUTE: "Do not route through this hook. Pick another pool; GuardedSwap will revert with HookNotCleared if you try.",
  UNVERIFIED: "No verdict yet. Call spar_check_hook before routing through this hook.",
};

export interface CompactVerdict {
  chainId: number;
  hook: Hex;
  grade: Grade;
  action: Action;
  summary: string;
  maxGapBps: number;
  /** The environment variant that exposed the lie: the trade run that got the quoted price when it looked like a quote. */
  exposingVariant: { run: string; check: string; title: string; gapBps: number | null } | null;
  /** Every check that failed or warned, one line each. */
  findings: string[];
  hookFlags: string[];
  touchesSwaps: boolean;
  codehash: Hex;
  forkBlock: number;
  probedAt: string;
  pool: { poolId: Hex; pair: string; fee: number } | null;
  reportUrl: string;
  advice: string;
}

function exposingVariant(r: Report): CompactVerdict["exposingVariant"] {
  const env = r.checks
    .filter((c) => c.id.startsWith("env_") && (c.status === "fail" || c.status === "warn"))
    .sort((a, b) => (b.gapBps ?? 0) - (a.gapBps ?? 0));
  const c: Check | undefined = env[0];
  if (!c) return null;
  const run = c.runs?.find((n) => n !== "trade" && n !== "quote") ?? c.runs?.[0] ?? c.id;
  return { run, check: c.id, title: c.title, gapBps: c.gapBps ?? null };
}

export function compactReport(r: Report): CompactVerdict {
  const action = actionFor(r.grade);
  const findings = r.checks
    .filter((c) => c.status === "fail" || c.status === "warn")
    .map((c) => `${c.status.toUpperCase()} ${c.id}: ${c.title}${c.gapBps ? ` (${c.gapBps} bps)` : ""}`);
  return {
    chainId: r.chainId,
    hook: r.hook,
    grade: r.grade,
    action,
    summary: r.summary,
    maxGapBps: r.maxGapBps,
    exposingVariant: exposingVariant(r),
    findings,
    hookFlags: flagNames(r.flags),
    touchesSwaps: r.flags.touchesSwaps,
    codehash: r.codehash,
    forkBlock: r.forkBlock,
    probedAt: r.probedAt,
    pool: r.pool
      ? { poolId: r.pool.poolId, pair: `${r.pool.symbol0 ?? "token0"}/${r.pool.symbol1 ?? "token1"}`, fee: r.pool.fee }
      : null,
    reportUrl: reportUrl(r.chainId, r.hook),
    advice: ADVICE[action],
  };
}

// ---------------------------------------------------------------- spar_check_hook

export async function checkHook(
  engine: EngineClient,
  args: { chainId: number; hook: Hex; poolId?: Hex },
  onProgress?: (msg: string) => void,
): Promise<CompactVerdict | { chainId: number; hook: Hex; action: Action; advice: string }> {
  if (isZeroAddress(args.hook)) {
    return { chainId: args.chainId, hook: args.hook, action: "ROUTE_OK", advice: "No hook on this pool; nothing to check." };
  }
  let last = "";
  const report = await engine.probe(args.chainId, args.hook, args.poolId, (j) => {
    const running = j.steps.find((s) => s.status === "running");
    const msg = running ? running.label : j.status;
    if (msg !== last) onProgress?.(msg);
    last = msg;
  });
  return compactReport(report);
}

// ---------------------------------------------------------------- spar_get_verdict

export async function getVerdict(engine: EngineClient, args: { chainId: number; hook: Hex }) {
  const [onchain, report] = await Promise.all([
    engine.verdict(args.chainId, args.hook).catch((e) => (e instanceof EngineError && e.status && e.status < 500 ? null : Promise.reject(e))),
    engine.report(args.chainId, args.hook),
  ]);
  const flags = decodeFlags(args.hook);
  const onchainGrade = onchain ? normalizeGrade(onchain.grade) : null;
  let action: Action;
  let advice: string;
  if (onchain && onchain.codehashMatches === false) {
    action = "DO_NOT_ROUTE";
    advice = "The hook's code changed since its verdict. GuardedSwap will revert with HookCodeChanged. Re-check with spar_check_hook.";
  } else {
    action = actionFor(onchainGrade ?? report?.grade ?? null);
    advice = ADVICE[action];
  }
  return {
    chainId: args.chainId,
    hook: args.hook,
    action,
    advice,
    touchesSwaps: flags.touchesSwaps,
    onchain: onchain
      ? {
          grade: onchainGrade,
          cleared: onchain.cleared,
          codehashMatches: onchain.codehashMatches,
          maxGapBps: onchain.maxGapBps ?? null,
          probedAt: onchain.probedAt ?? null,
          reportURI: onchain.reportURI ?? null,
        }
      : null,
    latestReport: report ? compactReport(report) : null,
  };
}

// ---------------------------------------------------------------- spar_preflight_route

export interface RouteHopIn {
  poolKey: PoolKeyJson;
  zeroForOne: boolean;
}

export interface RouteHopVerdict {
  index: number;
  hook: Hex;
  needsVerdict: boolean;
  why: string;
  grade: Grade | null;
  cleared: boolean;
  guardedSwapWouldRefuse: boolean;
  /** The GuardedSwap error this hop would revert with. */
  refusal: "HookNotCleared" | "HookCodeChanged" | null;
  reason: string | null;
  /** Grade stored in the chain's VerdictRegistry ("NONE" if never posted), when an on-chain check ran. */
  onchainGrade?: string;
  maxGapBps?: number;
  summary?: string;
  reportUrl?: string;
  /** Set when GuardedSwap allows the hop (the hook can't touch swaps) but Spar's report is FAIL, e.g. an LP trap. */
  avoid?: string;
}

export interface RouteVerdict {
  chainId: number;
  ok: boolean;
  decision: "ROUTE_OK" | "ASK_USER" | "REFUSE";
  summary: string;
  hops: RouteHopVerdict[];
  onchain?: { checked: boolean; ok?: boolean; badHop?: number | null; reason?: string | null; guardedSwap?: Hex; error?: string };
  nextStep: string;
}

export interface OnchainContext {
  publicClient: PublicClient<Transport, Chain>;
  guardedSwap: Hex;
}

export async function preflightRoute(
  engine: EngineClient,
  args: { chainId: number; hops: RouteHopIn[]; allowWarn?: boolean; probeMissing?: boolean },
  opts: { onchain?: OnchainContext; onProgress?: (msg: string) => void } = {},
): Promise<RouteVerdict> {
  const { chainId, hops, allowWarn = false, probeMissing = true } = args;
  if (!hops.length) throw new Error("hops must not be empty");

  let engineHops: PreflightHopOut[] | null = null;
  let engineError: string | null = null;
  const reports = new Map<string, CompactVerdict>();
  const chainHops: Array<OnchainHop | null> = hops.map(() => null);
  const gather = async () => {
    engineHops = (await engine.preflight(chainId, hops)).hops;
    if (opts.onchain) {
      const oc = opts.onchain;
      await Promise.all(hops.map(async (h, i) => (chainHops[i] = await onchainHop(oc, chainId, h, allowWarn).catch(() => null))));
    }
  };
  try {
    await gather();
    // Probe swap-touching hooks that Spar has never seen, that have no verdict on this chain's registry yet,
    // or whose code changed since their verdict. The engine posts the new verdict on-chain, so ask again after.
    const toProbe = new Set<string>();
    hops.forEach((h, i) => {
      const eh = engineHops![i];
      const ch = chainHops[i];
      if (!eh?.needsVerdict) return;
      if (eh.grade === null || (ch && !ch.ok && (ch.verdictGrade === "NONE" || ch.reason === "HookCodeChanged"))) {
        toProbe.add(h.poolKey.hooks.toLowerCase());
      }
    });
    if (probeMissing && toProbe.size) {
      for (const hook of toProbe) {
        opts.onProgress?.(`spar_check_hook ${hook}`);
        try {
          const v = await checkHook(engine, { chainId, hook: hook as Hex });
          if ("grade" in v) reports.set(hook, v);
        } catch (e) {
          opts.onProgress?.(`probe of ${hook} failed: ${(e as Error).message}`);
        }
      }
      await gather();
    }
    for (const h of engineHops ?? ([] as PreflightHopOut[])) {
      const key = h.hook.toLowerCase();
      // Also look up hooks that can't touch swaps: GuardedSwap lets them through, but a FAIL report
      // (an LP trap) is still a reason for an agent not to send volume there.
      if ((h.grade || (!h.needsVerdict && !isZeroAddress(h.hook))) && !reports.has(key)) {
        const r = await engine.report(chainId, h.hook).catch(() => null);
        if (r) reports.set(key, compactReport(r));
      }
    }
  } catch (e) {
    engineError = (e as Error).message;
  }

  const out: RouteHopVerdict[] = hops.map((hop, i) => {
    const hook = hop.poolKey.hooks;
    const local = needsVerdict(hook, hop.poolKey.fee);
    const eh = engineHops?.[i];
    const rep = reports.get(hook.toLowerCase());
    const grade = eh ? normalizeGrade(eh.grade) : null;
    const nv = eh ? eh.needsVerdict : local.needed;
    const codeChanged = /code ?hash|code changed|codechanged/i.test(eh?.reason ?? "");
    const cleared = eh ? eh.cleared || (allowWarn && grade === "WARN" && !codeChanged) : false;
    const refuse = nv && !cleared;
    let reason: string | null = eh?.reason ?? null;
    if (refuse && !reason) {
      reason = engineError
        ? `Spar engine unreachable (${engineError}); treat this swap-touching hook as unverified`
        : grade === null
          ? "no Spar verdict for this hook"
          : grade === "FAIL"
            ? `Spar grade FAIL${rep ? `: ${rep.summary}` : ""}`
            : grade === "WARN"
              ? "Spar grade WARN and allowWarn is false"
              : "not cleared";
    }
    const avoid = !nv && rep?.grade === "FAIL" ? `Spar report FAIL: ${rep.summary}` : undefined;
    return {
      index: i,
      hook,
      needsVerdict: nv,
      why: local.why,
      grade: grade ?? (avoid ? "FAIL" : null),
      cleared: nv ? cleared : true,
      guardedSwapWouldRefuse: refuse,
      refusal: refuse ? (codeChanged ? "HookCodeChanged" : "HookNotCleared") : null,
      reason: reason ?? avoid ?? null,
      ...(avoid ? { avoid } : {}),
      ...(rep ? { maxGapBps: rep.maxGapBps, summary: rep.summary, reportUrl: rep.reportUrl } : {}),
    };
  });

  let onchain: RouteVerdict["onchain"];
  if (opts.onchain) {
    const checked = chainHops.filter((c): c is OnchainHop => c !== null);
    if (checked.length === hops.length) {
      const bad = chainHops.findIndex((c) => c && !c.ok);
      onchain = { checked: true, ok: bad === -1, badHop: bad === -1 ? null : bad, reason: bad === -1 ? null : chainHops[bad]!.reason, guardedSwap: opts.onchain.guardedSwap };
      chainHops.forEach((c, i) => {
        if (!c) return;
        out[i].onchainGrade = c.verdictGrade;
        if (!c.ok && !out[i].guardedSwapWouldRefuse) {
          // The chain is the source of truth for what GuardedSwap refuses.
          out[i].guardedSwapWouldRefuse = true;
          out[i].cleared = false;
          out[i].refusal = (c.reason as RouteHopVerdict["refusal"]) ?? "HookNotCleared";
          out[i].reason =
            c.verdictGrade === "NONE"
              ? `no verdict on this chain's VerdictRegistry yet, so GuardedSwap refuses it (${c.reason})`
              : `GuardedSwap.preflight on-chain refuses this hop (${c.reason}, on-chain grade ${c.verdictGrade})`;
        }
      });
    } else {
      onchain = { checked: false, error: "could not read GuardedSwap/VerdictRegistry on this RPC", guardedSwap: opts.onchain.guardedSwap };
    }
  }

  const refused = out.filter((h) => h.guardedSwapWouldRefuse);
  const warned = out.filter((h) => h.needsVerdict && h.grade === "WARN" && !h.guardedSwapWouldRefuse);
  const avoided = out.filter((h) => h.avoid);
  const ok = refused.length === 0 && avoided.length === 0;
  const decision: RouteVerdict["decision"] = !ok ? "REFUSE" : warned.length ? "ASK_USER" : "ROUTE_OK";
  const summary = refused.length
    ? `GuardedSwap would refuse ${refused.length} of ${out.length} hop(s): ` +
      refused.map((h) => `hop ${h.index} (${h.hook}) ${h.refusal}: ${h.reason}`).join("; ")
    : avoided.length
      ? `GuardedSwap would allow it (the hook can't change swap prices), but avoid it: ` +
        avoided.map((h) => `hop ${h.index} (${h.hook}) ${h.avoid}`).join("; ")
    : warned.length
      ? `Route passes only because allowWarn is set; hops ${warned.map((h) => h.index).join(", ")} carry warnings the user must accept.`
      : `All ${out.length} hop(s) cleared: ${out.map((h) => (h.needsVerdict ? `hop ${h.index} ${h.grade}` : `hop ${h.index} no swap-touching hook`)).join(", ")}.`;
  const nextStep = !ok
    ? "Do not send this route. Drop the refused pools and preflight a route through other pools."
    : "Execute with GuardedSwap.swapExactIn (per-hop minAmountOut set from the quote) so the refusal is enforced on-chain.";
  return { chainId, ok, decision, summary, hops: out, ...(onchain ? { onchain } : {}), nextStep };
}
