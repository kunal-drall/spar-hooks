// HTTP client for the Spar engine API (specs/api.md).
import type { Grade, Hex, ProbeJob, Report } from "../../specs/report.ts";

export const DEFAULT_ENGINE_URL = "http://localhost:8787";

export interface PoolKeyJson {
  currency0: Hex;
  currency1: Hex;
  fee: number;
  tickSpacing: number;
  hooks: Hex;
}

export interface PreflightHopIn {
  poolKey: PoolKeyJson;
  zeroForOne: boolean;
}

export interface PreflightHopOut {
  hook: Hex;
  needsVerdict: boolean;
  grade: Grade | null;
  cleared: boolean;
  reason?: string;
}

export interface PreflightResponse {
  ok: boolean;
  hops: PreflightHopOut[];
}

/** GET /v1/verdicts: the decoded on-chain verdict plus clearance. Grade may come back as a name or the enum number. */
export interface VerdictResponse {
  grade: Grade | "NONE" | number | string;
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
  [k: string]: unknown;
}

export class EngineError extends Error {
  constructor(
    message: string,
    public status?: number,
  ) {
    super(message);
  }
}

const GRADE_BY_ENUM: Record<number, Grade | "NONE"> = { 0: "NONE", 1: "PASS", 2: "WARN", 3: "FAIL" };

export function normalizeGrade(g: unknown): Grade | null {
  if (g === null || g === undefined) return null;
  if (typeof g === "number") {
    const n = GRADE_BY_ENUM[g];
    return n && n !== "NONE" ? n : null;
  }
  const s = String(g).toUpperCase();
  if (s === "PASS" || s === "WARN" || s === "FAIL") return s;
  if (/^\d+$/.test(s)) return normalizeGrade(Number(s));
  return null;
}

export class EngineClient {
  readonly baseUrl: string;
  constructor(baseUrl = process.env.SPAR_ENGINE_URL ?? DEFAULT_ENGINE_URL) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  private async req<T>(method: string, path: string, body?: unknown, { allow404 = false } = {}): Promise<T | null> {
    let res: Response;
    try {
      res = await fetch(this.baseUrl + path, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new EngineError(`Spar engine unreachable at ${this.baseUrl} (${(e as Error).message})`);
    }
    if (res.status === 404 && allow404) return null;
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not json */
    }
    if (!res.ok) {
      const msg = (json as { error?: string } | null)?.error ?? text.slice(0, 200);
      throw new EngineError(`engine ${method} ${path} -> ${res.status}: ${msg}`, res.status);
    }
    return json as T;
  }

  health() {
    return this.req<{ ok: boolean; version: string; chains: number[] }>("GET", "/v1/health");
  }

  async startProbe(chainId: number, hook: Hex, poolId?: Hex): Promise<string> {
    const r = await this.req<{ id: string }>("POST", "/v1/probe", { chainId, hook, ...(poolId ? { poolId } : {}) });
    if (!r?.id) throw new EngineError("engine returned no probe id");
    return r.id;
  }

  async job(id: string): Promise<ProbeJob> {
    const j = await this.req<ProbeJob>("GET", `/v1/probe/${encodeURIComponent(id)}`);
    if (!j) throw new EngineError(`no job ${id}`);
    return j;
  }

  /** Poll a probe job until it is done or errors. Probes take under a minute. */
  async waitForJob(id: string, { timeoutMs = 150_000, intervalMs = 1_000, onStep }: { timeoutMs?: number; intervalMs?: number; onStep?: (j: ProbeJob) => void } = {}): Promise<ProbeJob> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const j = await this.job(id);
      onStep?.(j);
      if (j.status === "done" || j.status === "error") return j;
      if (Date.now() > deadline) throw new EngineError(`probe ${id} did not finish within ${Math.round(timeoutMs / 1000)}s`);
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  /** Start a probe and wait for its report. */
  async probe(chainId: number, hook: Hex, poolId?: Hex, onStep?: (j: ProbeJob) => void): Promise<Report> {
    const id = await this.startProbe(chainId, hook, poolId);
    const j = await this.waitForJob(id, { onStep });
    if (j.status === "error" || !j.report) throw new EngineError(`probe failed: ${j.error ?? "no report"}`);
    return j.report;
  }

  report(chainId: number, hook: Hex) {
    return this.req<Report>("GET", `/v1/reports/${chainId}/${hook}`, undefined, { allow404: true });
  }

  verdict(chainId: number, hook: Hex) {
    return this.req<VerdictResponse>("GET", `/v1/verdicts/${chainId}/${hook}`, undefined, { allow404: true });
  }

  async preflight(chainId: number, hops: PreflightHopIn[]): Promise<PreflightResponse> {
    const r = await this.req<PreflightResponse>("POST", "/v1/preflight", { chainId, hops });
    if (!r) throw new EngineError("empty preflight response");
    return r;
  }
}
