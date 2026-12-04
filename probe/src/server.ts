// Engine HTTP API (specs/api.md) on node:http. CORS open, JSON everywhere, SSE for live probe progress.
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { getAddress, isAddress, keccak256, type Hex } from "viem";
import type { Grade, ProbeJob, Report } from "../../specs/report.ts";
import { DATA_DIR, ENGINE_VERSION, HARNESS_DIR, chainIds, getChain } from "./config.ts";
import { initialSteps, probe, type ProbeEvent } from "./engine.ts";
import { hookFlags } from "./flags.ts";
import { redact } from "./harness.ts";
import { rpcClient } from "./resolve.ts";
import { REGISTRY_ABI, localRegistry, registryClient } from "./sign.ts";
import { getReport, listReports } from "./store.ts";

/** Chains where hooks are real third-party contracts: never list their FAIL/WARN reports publicly. */
export const REAL_CHAINS = new Set([1, 8453, 130]);
const CACHE_MS = 10 * 60 * 1000;
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const ZERO32 = `0x${"0".repeat(64)}`;
const GRADE_NAMES = ["NONE", "PASS", "WARN", "FAIL"] as const;

interface JobState {
  job: ProbeJob;
  events: ProbeEvent[];
  listeners: Set<ServerResponse>;
  createdAt: number;
  cacheKey: string;
}

const jobs = new Map<string, JobState>();
const byKey = new Map<string, string>();

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function sse(res: ServerResponse, e: ProbeEvent) {
  const data = e.type === "step" ? e.step : e.type === "run" ? e.run : e.type === "done" ? e.report : { message: e.message };
  res.write(`event: ${e.type}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > 256 * 1024) throw new HttpError(413, "body too large");
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function parseChain(v: unknown): number {
  const id = Number(v);
  if (!Number.isInteger(id) || !chainIds().includes(id)) throw new HttpError(400, `unsupported chainId ${v}; supported: ${chainIds().join(", ")}`);
  return id;
}

function parseHook(v: unknown): Hex {
  if (typeof v !== "string" || !isAddress(v, { strict: false })) throw new HttpError(400, "hook must be an address");
  return getAddress(v);
}

export function startProbe(input: { chainId: number; hook?: Hex; poolId?: Hex; local?: string }): { id: string; cached: boolean } {
  const cacheKey = input.local ? `local:${input.local}` : `${input.chainId}:${input.hook!.toLowerCase()}:${(input.poolId ?? "").toLowerCase()}`;
  const prev = byKey.get(cacheKey);
  if (prev) {
    const s = jobs.get(prev);
    if (s && s.job.status !== "error" && Date.now() - s.createdAt < CACHE_MS) return { id: prev, cached: true };
  }
  const id = randomUUID();
  const state: JobState = {
    job: { id, status: "queued", chainId: input.chainId, hook: input.hook ?? ZERO_ADDR, steps: initialSteps() },
    events: [],
    listeners: new Set(),
    createdAt: Date.now(),
    cacheKey,
  };
  jobs.set(id, state);
  byKey.set(cacheKey, id);
  const emit = (e: ProbeEvent) => {
    if (e.type === "step") {
      const i = state.job.steps.findIndex((s) => s.id === e.step.id);
      if (i >= 0) state.job.steps[i] = e.step;
    }
    if (e.type === "done") {
      state.job.report = e.report;
      state.job.hook = e.report.hook;
      state.job.status = "done";
    }
    state.events.push(e);
    for (const res of state.listeners) {
      sse(res, e);
      if (e.type === "done" || e.type === "error") res.end();
    }
    if (e.type === "done" || e.type === "error") state.listeners.clear();
  };
  state.job.status = "running";
  probe(
    { chainId: input.chainId, hook: input.hook, poolId: input.poolId, localHook: input.local, replayDelayMs: 250 },
    emit,
  ).catch((err) => {
    const message = redact(String(err?.message ?? err));
    state.job.status = "error";
    state.job.error = message;
    for (const s of state.job.steps) if (s.status === "running") s.status = "error";
    emit({ type: "error", message });
  });
  return { id, cached: false };
}

async function codehashOn(chainId: number, hook: Hex): Promise<Hex | null> {
  try {
    const code = await rpcClient(getChain(chainId).forkRpc).getCode({ address: hook });
    return code && code !== "0x" ? keccak256(code) : null;
  } catch {
    return null;
  }
}

export async function verdictFor(chainId: number, hook: Hex) {
  const reg = localRegistry();
  const empty = {
    chainId,
    hook,
    grade: "NONE" as (typeof GRADE_NAMES)[number],
    maxGapBps: 0,
    failedChecks: 0,
    probedAt: 0,
    forkBlock: 0,
    codehash: ZERO32,
    reportHash: ZERO32,
    attester: ZERO_ADDR,
    reportURI: "",
    registry: reg?.address ?? null,
    registryChainId: reg?.chainId ?? null,
    cleared: false,
    codehashMatches: null as boolean | null,
  };
  if (!reg) return empty;
  const pub = registryClient(reg);
  let v: any;
  try {
    v = await pub.readContract({ address: reg.address, abi: REGISTRY_ABI, functionName: "verdictOf", args: [BigInt(chainId), hook] });
  } catch {
    return empty;
  }
  const grade = GRADE_NAMES[Number(v.grade)] ?? "NONE";
  if (grade === "NONE") return empty;
  const current = await codehashOn(chainId, hook);
  const codehashMatches = current === null ? null : current.toLowerCase() === String(v.codehash).toLowerCase();
  let cleared = false;
  if (chainId === reg.chainId) {
    try {
      cleared = await pub.readContract({ address: reg.address, abi: REGISTRY_ABI, functionName: "isCleared", args: [hook, false] });
    } catch {
      cleared = false;
    }
  } else {
    cleared = grade === "PASS" && codehashMatches === true;
  }
  return {
    ...empty,
    grade,
    maxGapBps: Number(v.maxGapBps),
    failedChecks: Number(v.failedChecks),
    probedAt: Number(v.probedAt),
    forkBlock: Number(v.forkBlock),
    codehash: v.codehash,
    reportHash: v.reportHash,
    attester: v.attester,
    reportURI: v.reportURI,
    cleared,
    codehashMatches,
  };
}

/** Same rule as GuardedSwap.needsVerdict: any swap flag, or a dynamic-fee pool. */
export function needsVerdict(hook: Hex, fee: number): boolean {
  return BigInt(hook) !== 0n && (hookFlags(hook).touchesSwaps || fee === 0x800000);
}

async function preflight(b: any) {
  const chainId = parseChain(b?.chainId);
  if (!Array.isArray(b?.hops) || b.hops.length === 0) throw new HttpError(400, "hops must be a non-empty array");
  const hops = await Promise.all(
    b.hops.map(async (hop: any, i: number) => {
      const k = hop?.poolKey;
      if (!k || !isAddress(String(k.hooks ?? ""), { strict: false })) throw new HttpError(400, `hops[${i}].poolKey.hooks must be an address`);
      const hook = getAddress(k.hooks);
      const fee = Number(k.fee);
      const nv = needsVerdict(hook, fee);
      if (!nv) return { hook, needsVerdict: false, grade: null, cleared: true, reason: BigInt(hook) === 0n ? "no hook" : "hook cannot change swap prices" };
      const v = await verdictFor(chainId, hook);
      let grade: Grade | null = v.grade === "NONE" ? null : v.grade;
      let cleared = v.cleared;
      let reason: string | undefined;
      if (v.grade === "NONE") {
        const r = getReport(chainId, hook);
        grade = r?.grade ?? null;
        reason = r ? `no on-chain verdict; latest engine report says ${r.grade}` : "no verdict for this hook; probe it first (POST /v1/probe)";
        cleared = false;
      } else if (v.codehashMatches === false) {
        reason = "hook code changed since the verdict";
      } else if (!cleared) {
        reason = `verdict is ${v.grade}`;
      }
      return { hook, needsVerdict: true, grade, cleared, ...(reason ? { reason } : {}) };
    }),
  );
  return { ok: hops.every((h) => h.cleared), hops };
}

export function badge(grade: string | null): string {
  const g = grade ?? "UNCHECKED";
  const color = g === "PASS" ? "#1f9d55" : g === "WARN" ? "#d69e2e" : g === "FAIL" ? "#e53e3e" : "#718096";
  const lw = 38;
  const rw = 8 + g.length * 7;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${lw + rw}" height="20" role="img" aria-label="spar: ${g}"><title>spar: ${g}</title><rect width="${lw}" height="20" fill="#2d3748"/><rect x="${lw}" width="${rw}" height="20" fill="${color}"/><g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle"><text x="${lw / 2}" y="14">spar</text><text x="${lw + rw / 2}" y="14">${g}</text></g></svg>`;
}

/** Public list filter: real-chain hooks only appear when they PASS. */
export function publicList(items: { chainId: number; grade: Grade }[]) {
  return items.filter((i) => !REAL_CHAINS.has(i.chainId) || i.grade === "PASS");
}

async function route(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const p = url.pathname.replace(/\/+$/, "") || "/";
  const m = req.method ?? "GET";
  let mm: RegExpMatchArray | null;

  if (m === "GET" && p === "/v1/health") return send(res, 200, { ok: true, version: ENGINE_VERSION, chains: chainIds() });

  if (m === "POST" && p === "/v1/probe") {
    const b = await body(req);
    if (typeof b.local === "string") {
      if (!/^[A-Za-z]+Hook$/.test(b.local)) throw new HttpError(400, "local must be a bait name");
      return send(res, 202, startProbe({ chainId: 31337, local: b.local }));
    }
    const chainId = parseChain(b.chainId);
    const hook = parseHook(b.hook);
    const poolId = b.poolId === undefined || b.poolId === null || b.poolId === "" ? undefined : String(b.poolId);
    if (poolId && !/^0x[0-9a-fA-F]{64}$/.test(poolId)) throw new HttpError(400, "poolId must be 32 bytes hex");
    return send(res, 202, startProbe({ chainId, hook, poolId: poolId as Hex | undefined }));
  }

  if ((mm = p.match(/^\/v1\/probe\/([0-9a-f-]{36})\/events$/)) && m === "GET") {
    const s = jobs.get(mm[1]);
    if (!s) throw new HttpError(404, "no such probe");
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
    res.write(": spar\n\n");
    for (const e of s.events) sse(res, e);
    if (s.job.status === "done" || s.job.status === "error") return res.end();
    s.listeners.add(res);
    const ka = setInterval(() => res.write(": keepalive\n\n"), 15_000);
    req.on("close", () => {
      clearInterval(ka);
      s.listeners.delete(res);
    });
    return;
  }

  if ((mm = p.match(/^\/v1\/probe\/([0-9a-f-]{36})$/)) && m === "GET") {
    const s = jobs.get(mm[1]);
    if (!s) throw new HttpError(404, "no such probe");
    return send(res, 200, s.job);
  }

  if ((mm = p.match(/^\/v1\/reports\/(\d+)\/(0x[0-9a-fA-F]{40})$/)) && m === "GET") {
    const r = getReport(Number(mm[1]), mm[2]);
    if (!r) throw new HttpError(404, "no report for this hook");
    return send(res, 200, r);
  }

  if (p === "/v1/reports" && m === "GET") {
    const limit = Math.min(200, Number(url.searchParams.get("limit") ?? 50) || 50);
    const chainId = url.searchParams.get("chainId") ? Number(url.searchParams.get("chainId")) : undefined;
    const grade = url.searchParams.get("grade") ?? undefined;
    const items = publicList(listReports({ grade, chainId, limit: 1000 })).slice(0, limit);
    return send(res, 200, { items });
  }

  if ((mm = p.match(/^\/v1\/verdicts\/(\d+)\/(0x[0-9a-fA-F]{40})$/)) && m === "GET") {
    return send(res, 200, await verdictFor(Number(mm[1]), getAddress(mm[2])));
  }

  if (p === "/v1/preflight" && m === "POST") return send(res, 200, await preflight(await body(req)));

  if (p === "/v1/stats" && m === "GET") {
    const f = join(DATA_DIR, "stats.json");
    if (!existsSync(f)) return send(res, 200, { chains: [], updatedAt: null });
    return send(res, 200, JSON.parse(readFileSync(f, "utf8")));
  }

  if ((mm = p.match(/^\/v1\/badge\/(\d+)\/(0x[0-9a-fA-F]{40})\.svg$/)) && m === "GET") {
    const r = getReport(Number(mm[1]), mm[2]);
    res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "max-age=300" });
    return res.end(badge(r?.grade ?? null));
  }

  throw new HttpError(404, `no route for ${m} ${p}`);
}

export function createApp() {
  return createServer(async (req, res) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      return res.end();
    }
    try {
      await route(req, res);
    } catch (e: any) {
      const status = e instanceof HttpError ? e.status : 500;
      if (!res.headersSent) send(res, status, { error: redact(String(e?.message ?? e)) });
      else res.end();
    }
  });
}

export async function serve(port = 8787) {
  // Warm the harness build so the first probe doesn't pay for compilation.
  spawn("forge", ["build", "--root", HARNESS_DIR], { stdio: "ignore" }).on("error", () => undefined);
  const app = createApp();
  await new Promise<void>((r) => app.listen(port, r));
  process.stderr.write(`spar engine ${ENGINE_VERSION} on http://localhost:${port} (chains ${chainIds().join(", ")})\n`);
  return app;
}
