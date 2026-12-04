// spar scan: probe a list of real hooks on read-only forks, keep per-hook results private (probe/data, gitignored)
// and publish aggregates only (probe/data/stats.json, served at /v1/stats).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getAddress, isAddress, type Hex } from "viem";
import type { CheckId, Grade } from "../../specs/report.ts";
import { DATA_DIR, REPO_DIR, getChain } from "./config.ts";
import { probe } from "./engine.ts";
import { findPoolKeys, poolIdOf } from "./resolve.ts";

export interface Target {
  hook: Hex;
  poolId?: Hex;
}

/** Pull (hook, poolId?) pairs for one chain out of any reasonable JSON layout. */
export function collectTargets(j: unknown, chainId: number): Target[] {
  const out = new Map<string, Target>();
  for (const k of findPoolKeys(j, chainId)) {
    const t = out.get(k.hooks.toLowerCase());
    if (!t || !t.poolId) out.set(k.hooks.toLowerCase(), { hook: k.hooks, poolId: poolIdOf(k) });
  }
  const seen = new Set<unknown>();
  const walk = (v: unknown, ctx?: number) => {
    if (!v || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) return v.forEach((x) => walk(x, ctx));
    const o = v as Record<string, any>;
    const c = o.chainId !== undefined ? Number(o.chainId) : ctx;
    const hook = o.hook ?? o.hooks ?? o.address;
    if (typeof hook === "string" && isAddress(hook, { strict: false }) && (c === undefined || c === chainId) && BigInt(hook) & 0x3fffn) {
      const key = hook.toLowerCase();
      const poolId = typeof o.poolId === "string" && /^0x[0-9a-fA-F]{64}$/.test(o.poolId) ? (o.poolId as Hex) : undefined;
      if (!out.has(key) || (!out.get(key)!.poolId && poolId)) out.set(key, { hook: getAddress(hook), poolId: poolId ?? out.get(key)?.poolId });
    }
    for (const [k, x] of Object.entries(o)) walk(x, /^\d+$/.test(k) ? Number(k) : c);
  };
  walk(j);
  return [...out.values()];
}

interface Row {
  hook: Hex;
  grade?: Grade;
  maxGapBps?: number;
  failed?: CheckId[];
  error?: string;
  durationMs?: number;
  at: string;
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

export function aggregate(chainId: number, rows: Row[]) {
  const ok = rows.filter((r) => r.grade);
  const failByCheck: Record<string, number> = {};
  for (const r of ok) for (const c of r.failed ?? []) failByCheck[c] = (failByCheck[c] ?? 0) + 1;
  const gaps = ok.map((r) => r.maxGapBps ?? 0);
  return {
    chainId,
    hooksProbed: ok.length,
    pass: ok.filter((r) => r.grade === "PASS").length,
    warn: ok.filter((r) => r.grade === "WARN").length,
    fail: ok.filter((r) => r.grade === "FAIL").length,
    errors: rows.length - ok.length,
    medianGapBps: median(gaps),
    worstGapBps: gaps.length ? Math.max(...gaps) : 0,
    flaggedByCheck: failByCheck,
    medianDurationMs: median(ok.map((r) => r.durationMs ?? 0)),
  };
}

export async function scan(opts: { chain: string; from: string; limit?: number; rpc?: string; fresh?: boolean }) {
  const chain = getChain(opts.chain);
  if (chain.local) throw new Error("scan is for real chains; use `spar demo` for the local fork");
  const path = isAbsolute(opts.from) ? opts.from : join(REPO_DIR, opts.from);
  if (!existsSync(path)) throw new Error(`${opts.from} not found`);
  const targets = collectTargets(JSON.parse(readFileSync(path, "utf8")), chain.chainId).slice(0, opts.limit ?? Infinity);
  mkdirSync(DATA_DIR, { recursive: true });
  const resultsPath = join(DATA_DIR, `scan-${chain.chainId}.json`);
  const prev: Record<string, Row> = !opts.fresh && existsSync(resultsPath) ? JSON.parse(readFileSync(resultsPath, "utf8")) : {};
  process.stderr.write(`scan ${chain.name}: ${targets.length} hooks from ${opts.from}\n`);
  let i = 0;
  for (const t of targets) {
    i++;
    const key = t.hook.toLowerCase();
    if (prev[key]?.grade) continue;
    const t0 = Date.now();
    try {
      let timer: NodeJS.Timeout | undefined;
      const r = await Promise.race([
        probe({ chainId: chain.chainId, hook: t.hook, poolId: t.poolId, rpc: opts.rpc, post: false }),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error("probe timed out after 300s")), 300_000);
        }),
      ]).finally(() => clearTimeout(timer));
      prev[key] = {
        hook: t.hook,
        grade: r.grade,
        maxGapBps: r.maxGapBps,
        failed: r.checks.filter((c) => c.status === "fail" || c.status === "warn").map((c) => c.id),
        durationMs: r.durationMs,
        at: new Date().toISOString(),
      };
      // Progress shows the grade only, never which real hook got it.
      process.stderr.write(`  [${i}/${targets.length}] ${r.grade} in ${(r.durationMs / 1000).toFixed(1)}s\n`);
    } catch (e: any) {
      prev[key] = { hook: t.hook, error: String(e?.message ?? e).split("\n")[0].slice(0, 200), durationMs: Date.now() - t0, at: new Date().toISOString() };
      process.stderr.write(`  [${i}/${targets.length}] error: ${prev[key].error}\n`);
    }
    writeFileSync(resultsPath, JSON.stringify(prev, null, 1));
    writeStats(chain.chainId, Object.values(prev));
    await new Promise((r) => setTimeout(r, 3000)); // breathing room for public RPC rate limits
  }
  writeStats(chain.chainId, Object.values(prev));
  const a = aggregate(chain.chainId, Object.values(prev));
  process.stdout.write(`${JSON.stringify(a, null, 2)}\n`);
}

export function writeStats(chainId: number, rows: Row[]) {
  const p = join(DATA_DIR, "stats.json");
  const cur = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : { chains: [] };
  const chains = (cur.chains as any[]).filter((c) => c.chainId !== chainId);
  chains.push(aggregate(chainId, rows));
  chains.sort((a, b) => a.chainId - b.chainId);
  writeFileSync(p, JSON.stringify({ chains, updatedAt: new Date().toISOString() }, null, 2));
}
