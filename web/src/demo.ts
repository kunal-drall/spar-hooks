// Demo mode: replays reports the engine recorded on the local fork (specs/fixtures/recorded), or the spec samples.
// The UI labels everything from here as "demo data". It never stands in for a hook it doesn't have.

import type { Hex, ProbeStep, Report, Run } from "../../specs/report";
import liarJson from "../../specs/fixtures/liar-fail.json";
import honestJson from "../../specs/fixtures/honest-pass.json";
import honeypotJson from "../../specs/fixtures/honeypot-fail.json";
import type { ProbeHandlers, ProbeTarget } from "./api";
import { STEP_LABELS, feeLabel, fmtAmount, fmtInt, outToken } from "./format";

const fixtureLiar = liarJson as unknown as Report;
const fixtureHonest = honestJson as unknown as Report;
const fixtureHoneypot = honeypotJson as unknown as Report;

export interface DemoHook {
  key: string;
  label: string;
  blurb: string;
  chainId: number;
  hook: Hex;
  report: Report;
}

// Reports the engine recorded for the seven bait and control hooks on the local demo fork
// (specs/fixtures/recorded/<ContractName>.json). The spec samples are the fallback.
const recordedFiles = import.meta.glob<Report>("../../specs/fixtures/recorded/*.json", { eager: true, import: "default" });

const RECORDED_META: Record<string, { key: string; label: string; blurb: string; order: number }> = {
  QuoteLiarHook: { key: "liar", label: "Quote liar", blurb: "Quotes 0.30%, charges 18%", order: 0 },
  HonestFeeHook: { key: "honest", label: "Honest control", blurb: "Same fee for quotes and trades", order: 1 },
  HoneypotHook: { key: "honeypot", label: "Honeypot", blurb: "Buying works, selling reverts", order: 2 },
  LPTrapHook: { key: "lpTrap", label: "LP trap", blurb: "Swaps work, withdrawals don't", order: 3 },
  OriginLiarHook: { key: "originLiar", label: "Origin liar", blurb: "Honest only when tx.origin is empty", order: 4 },
  GasLiarHook: { key: "gasLiar", label: "Gas liar", blurb: "Honest only with a 30M gas limit", order: 5 },
  PriorityFeeHook: { key: "priorityFee", label: "Priority-fee hook", blurb: "Fee rises with the tip (MEV-tax shape)", order: 6 },
};

const recorded: DemoHook[] = Object.entries(recordedFiles)
  .map(([path, report]) => {
    const name = path.split("/").pop()!.replace(/\.json$/, "");
    const m = RECORDED_META[name] ?? { key: name, label: name, blurb: report.summary, order: 10 };
    return { ...m, chainId: report.chainId, hook: report.hook, report };
  })
  .sort((a, b) => a.order - b.order)
  .map(({ order: _order, ...d }) => d);

const fixtures: DemoHook[] = [
  { key: "liar", label: "Quote liar", blurb: "Quotes 0.30%, charges 18%", chainId: fixtureLiar.chainId, hook: fixtureLiar.hook, report: fixtureLiar },
  { key: "honest", label: "Honest control", blurb: "Same fee for quotes and trades", chainId: fixtureHonest.chainId, hook: fixtureHonest.hook, report: fixtureHonest },
  { key: "honeypot", label: "Honeypot", blurb: "Buying works, selling reverts", chainId: fixtureHoneypot.chainId, hook: fixtureHoneypot.hook, report: fixtureHoneypot },
];

export const DEMO_HOOKS: DemoHook[] = recorded.some((d) => d.key === "liar") && recorded.some((d) => d.key === "honest") ? recorded : fixtures;

export const LIAR_REPORT = DEMO_HOOKS.find((d) => d.key === "liar")!.report;

export function demoReport(chainId: number, hook: string): Report | null {
  const h = hook.toLowerCase();
  const d = DEMO_HOOKS.find((x) => x.chainId === chainId && x.hook.toLowerCase() === h);
  return d ? d.report : null;
}

export function demoReports(): Report[] {
  return DEMO_HOOKS.map((d) => d.report);
}

/** Step timings in ms, roughly matching a local-fork probe (~8 s). */
const TIMING: Record<ProbeStep["id"], number> = {
  resolve: 450,
  fork: 1100,
  flags: 250,
  static: 700,
  quote: 650,
  trade: 900,
  variants: 1900,
  round_trip: 850,
  lp_exit: 800,
  grade: 300,
  sign: 400,
};

function stepDetail(r: Report, id: ProbeStep["id"]): string | undefined {
  const p = r.pool;
  const out = outToken(r);
  switch (id) {
    case "resolve":
      return p ? `${p.symbol0}/${p.symbol1}, ${feeLabel(p.fee)}, tick spacing ${p.tickSpacing}` : "No pool found";
    case "fork":
      return `Block ${fmtInt(r.forkBlock)} on ${r.chainName}`;
    case "flags": {
      const on = Object.entries(r.flags)
        .filter(([k, v]) => v === true && k !== "touchesSwaps")
        .map(([k]) => k);
      return on.length ? `${on.join(", ")}${r.flags.touchesSwaps ? ". Can change swap prices." : ""}` : "No hook permissions set";
    }
    case "static": {
      const proxy = r.checks.find((c) => c.id === "upgradeable_proxy");
      const src = r.checks.find((c) => c.id === "unverified_source");
      return [proxy?.title, src?.title].filter(Boolean).join(". ");
    }
    case "quote": {
      const q = r.runs.find((x) => x.name === "quote");
      return q ? `Quoted ${fmtAmount(q.amountOut, out.decimals)} ${out.symbol}` : undefined;
    }
    case "trade": {
      const t = r.runs.find((x) => x.name === "trade");
      if (!t) return undefined;
      if (t.reverted) return "The trade reverted";
      return `Received ${fmtAmount(t.amountOut, out.decimals)} ${out.symbol}, ${fmtInt(t.gapBps ?? 0)} bps from the quote`;
    }
    case "variants": {
      const n = r.runs.filter((x) => x.name.startsWith("trade:")).length;
      return `${n} variants run`;
    }
    case "round_trip":
      return r.checks.find((c) => c.id === "round_trip")?.title;
    case "lp_exit":
      return r.checks.find((c) => c.id === "lp_exit")?.title;
    case "grade":
      return `${r.grade}, worst gap ${fmtInt(r.maxGapBps)} bps`;
    case "sign":
      return r.signature ? `Signed by ${r.signature.attester}` : "Sample reports are not signed";
  }
}

function runsForStep(r: Report, id: ProbeStep["id"]): Run[] {
  switch (id) {
    case "quote":
      return r.runs.filter((x) => x.name === "quote");
    case "trade":
      return r.runs.filter((x) => x.name === "trade");
    case "variants":
      return r.runs.filter((x) => x.name.startsWith("trade:"));
    case "round_trip":
      return r.runs.filter((x) => x.name.startsWith("round_trip"));
    case "lp_exit":
      return r.runs.filter((x) => x.name.startsWith("lp_exit"));
    default:
      return [];
  }
}

/** Replays a fixture through the probe handlers. Returns a cancel function. */
export function replayDemo(target: ProbeTarget, h: ProbeHandlers): () => void {
  const report = demoReport(target.chainId, target.hook);
  const timers: ReturnType<typeof setTimeout>[] = [];
  const at = (ms: number, fn: () => void) => timers.push(setTimeout(fn, ms));

  if (!report) {
    at(400, () =>
      h.onError(
        `Demo mode has ${DEMO_HOOKS.length} sample hooks on the local demo chain, and this isn't one of them. Start the engine to probe any hook.`,
      ),
    );
    return () => timers.forEach(clearTimeout);
  }

  let t = 250;
  for (const id of Object.keys(TIMING) as ProbeStep["id"][]) {
    const dur = TIMING[id];
    const label = STEP_LABELS[id];
    at(t, () => h.onStep({ id, status: "running", label }));
    const runs = runsForStep(report, id);
    runs.forEach((run, i) => at(t + ((i + 1) * dur) / (runs.length + 1), () => h.onRun(run)));
    const skip = id === "sign" && !report.signature;
    at(t + dur, () => h.onStep({ id, status: skip ? "skip" : "done", label, detail: stepDetail(report, id) }));
    t += dur;
  }
  at(t + 150, () => h.onDone(report));

  return () => timers.forEach(clearTimeout);
}
