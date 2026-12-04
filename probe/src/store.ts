// Report store under probe/data/reports (gitignored). One latest report per (chain, hook).
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Grade, Report } from "../../specs/report.ts";
import { DATA_DIR } from "./config.ts";

const DIR = join(DATA_DIR, "reports");

function file(chainId: number, hook: string) {
  return join(DIR, `${chainId}-${hook.toLowerCase()}.json`);
}

export function saveReport(r: Report): void {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(file(r.chainId, r.hook), JSON.stringify(r, null, 2));
}

export function getReport(chainId: number, hook: string): Report | null {
  const p = file(chainId, hook);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

export interface ReportSummary {
  id: string;
  chainId: number;
  hook: string;
  grade: Grade;
  maxGapBps: number;
  summary: string;
  probedAt: string;
}

export function listReports(f: { grade?: string; chainId?: number; limit?: number } = {}): ReportSummary[] {
  if (!existsSync(DIR)) return [];
  const items: ReportSummary[] = [];
  for (const n of readdirSync(DIR)) {
    if (!n.endsWith(".json")) continue;
    try {
      const r: Report = JSON.parse(readFileSync(join(DIR, n), "utf8"));
      if (f.grade && r.grade !== f.grade.toUpperCase()) continue;
      if (f.chainId && r.chainId !== f.chainId) continue;
      items.push({ id: r.id, chainId: r.chainId, hook: r.hook, grade: r.grade, maxGapBps: r.maxGapBps, summary: r.summary, probedAt: r.probedAt });
    } catch {
      // skip corrupt files
    }
  }
  items.sort((a, b) => b.probedAt.localeCompare(a.probedAt));
  return items.slice(0, f.limit ?? 50);
}
