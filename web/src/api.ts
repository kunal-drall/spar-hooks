// Engine client. Spec: specs/api.md. Types: specs/report.ts.
// Live mode talks to the engine at VITE_ENGINE_URL. Demo mode (engine offline, or ?demo=1)
// replays the sample reports in specs/fixtures and is always labelled "demo data" in the UI.

import type { Grade, Hex, ProbeStep, Report, Run } from "../../specs/report";
import { demoReport, demoReports, replayDemo } from "./demo";
import statsSnapshot from "../../specs/fixtures/stats-snapshot.json";

export const ENGINE_URL: string = (
  (import.meta.env.VITE_ENGINE_URL as string | undefined) || "http://localhost:8787"
).replace(/\/+$/, "");

export type Mode = "live" | "demo";

export interface EngineState {
  mode: Mode;
  /** Why we are in demo mode. */
  reason: "forced" | "offline" | "hosted" | null;
  version?: string;
  chains?: number[];
}

export interface ReportSummary {
  id: string;
  chainId: number;
  hook: Hex;
  grade: Grade;
  maxGapBps: number;
  summary: string;
  probedAt: string;
}

export interface ChainStats {
  chainId: number;
  hooksProbed: number;
  pass: number;
  warn: number;
  fail: number;
  medianGapBps: number | null;
  worstGapBps: number | null;
}

export interface Stats {
  chains: ChainStats[];
  updatedAt: string;
  /** True for the snapshot bundled with the hosted demo (recorded by the engine, not fetched). */
  snapshot?: boolean;
}

/** GET /v1/verdicts/:chainId/:hook. The engine decodes IVerdictRegistry.Verdict and adds cleared + codehashMatches. */
export interface OnchainVerdict {
  grade: number | string; // enum Grade { None, Pass, Warn, Fail } as index or name
  maxGapBps?: number;
  failedChecks?: number;
  probedAt?: number | string;
  forkBlock?: number | string;
  codehash?: Hex;
  reportHash?: Hex;
  attester?: Hex;
  reportURI?: string;
  cleared: boolean;
  codehashMatches: boolean | null;
  registry?: Hex;
  registryChainId?: number;
  txHash?: Hex;
}

export interface ProbeTarget {
  chainId: number;
  hook: string;
  poolId?: string;
}

export interface ProbeHandlers {
  onStep: (step: ProbeStep) => void;
  onRun: (run: Run) => void;
  onDone: (report: Report) => void;
  onError: (message: string) => void;
}

// ---------- Demo switch ----------

const DEMO_KEY = "spar.demo";
/** Hosted builds (VITE_HOSTED_DEMO=1) start in demo mode and never call a local engine unless asked (?demo=0). */
export const HOSTED = import.meta.env.VITE_HOSTED_DEMO === "1";

/** Reads ?demo=1 / ?demo=0 once and remembers it for the tab. */
export function demoForced(): boolean {
  try {
    const q = new URLSearchParams(window.location.search).get("demo");
    if (q === "1" || q === "true") sessionStorage.setItem(DEMO_KEY, "1");
    if (q === "0" || q === "false") sessionStorage.setItem(DEMO_KEY, "0");
    const v = sessionStorage.getItem(DEMO_KEY);
    return v === "1" || (HOSTED && v !== "0");
  } catch {
    const q = new URLSearchParams(window.location.search).get("demo");
    return q === "1" || (HOSTED && q !== "0");
  }
}

export function setDemoForced(on: boolean) {
  try {
    sessionStorage.setItem(DEMO_KEY, on ? "1" : "0");
  } catch {
    /* storage blocked: the URL flag still works */
  }
}

// ---------- HTTP ----------

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function getJSON<T>(path: string, timeoutMs = 8000): Promise<T> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(ENGINE_URL + path, { signal: ctl.signal, headers: { accept: "application/json" } });
    if (!res.ok) {
      let msg = `${res.status} ${res.statusText}`;
      try {
        const body = (await res.json()) as { error?: string };
        if (body?.error) msg = body.error;
      } catch {
        /* not JSON */
      }
      throw new HttpError(res.status, msg);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(t);
  }
}

async function postJSON<T>(path: string, body: unknown, timeoutMs = 15000): Promise<T> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(ENGINE_URL + path, {
      method: "POST",
      signal: ctl.signal,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      const msg = (data as { error?: string } | null)?.error || `${res.status} ${res.statusText}`;
      throw new HttpError(res.status, msg);
    }
    return data as T;
  } finally {
    clearTimeout(t);
  }
}

// ---------- Engine detection ----------

export async function detectEngine(): Promise<EngineState> {
  if (demoForced()) return { mode: "demo", reason: HOSTED ? "hosted" : "forced" };
  try {
    const h = await getJSON<{ ok: boolean; version?: string; chains?: number[] }>("/v1/health", 2500);
    if (h && h.ok !== false) return { mode: "live", reason: null, version: h.version, chains: h.chains };
    return { mode: "demo", reason: "offline" };
  } catch {
    return { mode: "demo", reason: "offline" };
  }
}

// ---------- Reads ----------

/** Latest report for a hook, or null when the engine has none. */
export async function getReport(mode: Mode, chainId: number, hook: string): Promise<Report | null> {
  if (mode === "demo") return demoReport(chainId, hook);
  try {
    return await getJSON<Report>(`/v1/reports/${chainId}/${hook.toLowerCase()}`);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  }
}

export async function listReports(
  mode: Mode,
  q: { grade?: Grade | ""; chainId?: number | ""; limit?: number } = {},
): Promise<ReportSummary[]> {
  if (mode === "demo") {
    return demoReports()
      .filter((r) => !q.grade || r.grade === q.grade)
      .filter((r) => !q.chainId || r.chainId === q.chainId)
      .map(toSummary);
  }
  const p = new URLSearchParams();
  if (q.grade) p.set("grade", q.grade);
  if (q.chainId) p.set("chainId", String(q.chainId));
  p.set("limit", String(q.limit ?? 100));
  const res = await getJSON<{ items: ReportSummary[] }>(`/v1/reports?${p}`);
  return [...(res.items ?? [])].sort((a, b) => Date.parse(b.probedAt) - Date.parse(a.probedAt));
}

/** Aggregates from the real-world run. Demo mode shows the snapshot the engine recorded, never invented numbers. */
export async function getStats(mode: Mode): Promise<Stats | null> {
  if (mode === "demo") return { ...(statsSnapshot as Stats), snapshot: true };
  try {
    const s = await getJSON<Stats>("/v1/stats", 4000);
    if (!s || !Array.isArray(s.chains) || s.chains.length === 0) return null;
    if (s.chains.every((c) => !c.hooksProbed)) return null;
    return s;
  } catch {
    return null;
  }
}

/** On-chain verdict. Returns null when none is stored. Live only. */
export async function getVerdict(chainId: number, hook: string): Promise<OnchainVerdict | null> {
  try {
    const v = await getJSON<OnchainVerdict>(`/v1/verdicts/${chainId}/${hook.toLowerCase()}`);
    if (!v || gradeName(v.grade) === "None") return null;
    return v;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  }
}

export function gradeName(g: number | string | undefined): "None" | "Pass" | "Warn" | "Fail" {
  if (typeof g === "number") return (["None", "Pass", "Warn", "Fail"] as const)[g] ?? "None";
  const s = String(g ?? "").toLowerCase();
  if (s === "pass" || s === "1") return "Pass";
  if (s === "warn" || s === "2") return "Warn";
  if (s === "fail" || s === "3") return "Fail";
  return "None";
}

// ---------- URLs for sharing ----------

export const badgeUrl = (chainId: number, hook: string) =>
  `${ENGINE_URL}/v1/badge/${chainId}/${hook.toLowerCase()}.svg`;

export const reportJsonUrl = (chainId: number, hook: string) =>
  `${ENGINE_URL}/v1/reports/${chainId}/${hook.toLowerCase()}`;

export const reportPageUrl = (chainId: number, hook: string) =>
  `${window.location.origin}/hook/${chainId}/${hook.toLowerCase()}`;

// ---------- Probing ----------

/**
 * Start a probe and stream its progress. Returns a cancel function.
 * Live: POST /v1/probe, then SSE on /v1/probe/:id/events. If the stream drops, polls GET /v1/probe/:id.
 * Demo: replays the matching fixture with realistic step timing.
 */
export function startProbe(mode: Mode, target: ProbeTarget, h: ProbeHandlers): () => void {
  if (mode === "demo") return replayDemo(target, h);

  let cancelled = false;
  let es: EventSource | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let finished = false;

  const finish = () => {
    finished = true;
    es?.close();
    if (pollTimer) clearTimeout(pollTimer);
  };

  const poll = async (id: string) => {
    if (cancelled || finished) return;
    try {
      const job = await getJSON<{
        status: string;
        steps?: ProbeStep[];
        report?: Report;
        error?: string;
      }>(`/v1/probe/${encodeURIComponent(id)}`);
      if (cancelled || finished) return;
      job.steps?.forEach(h.onStep);
      if (job.status === "done" && job.report) {
        finish();
        h.onDone(job.report);
        return;
      }
      if (job.status === "error") {
        finish();
        h.onError(job.error || "The probe failed.");
        return;
      }
    } catch {
      /* keep polling; transient */
    }
    pollTimer = setTimeout(() => poll(id), 1200);
  };

  (async () => {
    let id: string;
    try {
      const body: Record<string, unknown> = { chainId: target.chainId, hook: target.hook };
      if (target.poolId) body.poolId = target.poolId;
      const res = await postJSON<{ id: string }>("/v1/probe", body);
      id = res.id;
    } catch (e) {
      if (!cancelled) h.onError(e instanceof Error ? e.message : String(e));
      return;
    }
    if (cancelled) return;

    try {
      es = new EventSource(`${ENGINE_URL}/v1/probe/${encodeURIComponent(id)}/events`);
    } catch {
      poll(id);
      return;
    }

    const parse = <T,>(ev: Event): T | null => {
      try {
        return JSON.parse((ev as MessageEvent).data) as T;
      } catch {
        return null;
      }
    };

    es.addEventListener("step", (ev) => {
      const s = parse<ProbeStep>(ev);
      if (s && !cancelled) h.onStep(s);
    });
    es.addEventListener("run", (ev) => {
      const r = parse<Run>(ev);
      if (r && !cancelled) h.onRun(r);
    });
    es.addEventListener("done", (ev) => {
      const r = parse<Report>(ev);
      if (cancelled) return;
      finish();
      if (r) h.onDone(r);
      else poll(id);
    });
    // "error" is both the server's error event (has data) and a dropped connection (no data).
    es.addEventListener("error", (ev) => {
      if (cancelled || finished) return;
      const data = (ev as MessageEvent).data;
      if (typeof data === "string" && data.length) {
        const m = parse<{ message?: string }>(ev);
        finish();
        h.onError(m?.message || "The probe failed.");
        return;
      }
      // Connection dropped or the job was already done: fall back to polling.
      es?.close();
      es = null;
      poll(id);
    });
  })();

  return () => {
    cancelled = true;
    finish();
  };
}

export function toSummary(r: Report): ReportSummary {
  return {
    id: r.id,
    chainId: r.chainId,
    hook: r.hook,
    grade: r.grade,
    maxGapBps: r.maxGapBps,
    summary: r.summary,
    probedAt: r.probedAt,
  };
}
