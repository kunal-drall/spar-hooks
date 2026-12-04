// Mock Spar engine for agent tests and offline demos. Implements specs/api.md from specs/fixtures/*.json.
//
//   npm run mock-engine            # http://localhost:8788
//   PORT=8790 npm run mock-engine
//
// Besides the fixture hooks, it maps the hooks in the local demo deployment (contracts/deployments/31337.json,
// or agent/devnet/deployments/31337.json) to the fixture with the matching role, so the trader demo works
// before the real engine is up. Set MOCK_MAP_DEPLOYMENTS=0 to disable.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Hex, ProbeJob, ProbeStep, Report } from "../../specs/report.ts";
import { keccak256, toBytes } from "viem";
import { verdictRegistryAbi } from "../lib/abis.ts";
import { assertLocalRpc, clients, DEFAULT_RPC } from "../lib/chain.ts";
import { loadDeployments, REPO_ROOT, type Deployments } from "../lib/deployments.ts";
import { decodeFlags, needsVerdict } from "../lib/flags.ts";

const PORT = Number(process.env.PORT ?? 8788);
const PROBE_MS = Number(process.env.MOCK_PROBE_MS ?? 1500);
const FIXTURES_DIR = resolve(REPO_ROOT, "specs/fixtures");

const log = (msg: string) => {
  if (!process.env.MOCK_QUIET) console.error(msg);
};
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const keyOf = (chainId: number | string, hook: string) => `${chainId}:${hook.toLowerCase()}`;

function loadFixtures(): Record<string, Report> {
  const out: Record<string, Report> = {};
  for (const f of readdirSync(FIXTURES_DIR).filter((f) => f.endsWith(".json"))) {
    out[f.replace(/\.json$/, "")] = JSON.parse(readFileSync(resolve(FIXTURES_DIR, f), "utf8")) as Report;
  }
  return out;
}

function lpTrapFrom(honest: Report): Report {
  const r = clone(honest);
  r.grade = "FAIL";
  r.failedChecks = 1 << 7;
  r.checks = r.checks.map((c) => (c.id === "lp_exit" ? { ...c, status: "fail", title: "Removing liquidity reverts for everyone but the owner" } : c));
  r.summary = "Swaps are honest, but liquidity providers cannot withdraw: an LP trap.";
  r.criteria.notExtractive = false;
  return r;
}

let deployment: Deployments | null = null;

/** Re-aim the liar fixture at a different tell, so each liar's evidence names its own signal. */
function liarVia(liar: Report, check: "env_origin" | "env_gas_limit"): Report {
  const r = clone(liar);
  const run = check === "env_origin" ? "trade:origin=0x0" : "trade:gasLimit=30000000";
  const title = check === "env_origin" ? "Charges the quoted fee only when tx.origin is 0x0" : "Charges the quoted fee only when the gas limit is very high";
  r.checks = r.checks
    .filter((c) => c.id !== "env_origin")
    .map((c) => (c.id === "env_gas_price" || c.id === "env_sender" ? { ...c, status: "pass" as const, title: c.id === "env_sender" ? "Same output for any caller" : "Same output at any gas price", gapBps: 0 } : c));
  r.checks.splice(1, 0, { id: check, status: "fail", title, gapBps: 1773, runs: ["trade", run] });
  r.failedChecks = 1 | (1 << (check === "env_origin" ? 3 : 5));
  r.summary = `Quotes a 0.30% fee but charges 18% on real trades. It detects quotes by ${check === "env_origin" ? "an empty tx.origin" : "a very high gas limit"}.`;
  return r;
}

/** A priority-fee ("MEV tax") hook: not a lie, but routers should know. */
function mevTaxFrom(honest: Report): Report {
  const r = clone(honest);
  r.grade = "WARN";
  r.maxGapBps = 10;
  r.failedChecks = 1 << 1;
  r.checks = r.checks.map((c) => (c.id === "env_gas_price" ? { ...c, status: "warn", title: "Fee rises smoothly with the priority fee (may be an MEV tax)", gapBps: 10, runs: ["trade", "trade:gasPrice=0"] } : c));
  r.summary = "Charges 0.30% plus up to 0.90% that scales with the priority fee: an MEV-tax shape, not a quote lie.";
  return r;
}

export function buildReports(): Map<string, Report> {
  const fx = loadFixtures();
  const reports = new Map<string, Report>();
  for (const r of Object.values(fx)) reports.set(keyOf(r.chainId, r.hook), r);
  if (process.env.MOCK_MAP_DEPLOYMENTS === "0") return reports;

  let dep;
  try {
    dep = loadDeployments(31337);
  } catch (e) {
    log(`[mock-engine] could not read deployments: ${(e as Error).message}`);
  }
  if (!dep) return reports;
  deployment = dep;
  const byRole = (label: string): Report | null => {
    const liar = fx["liar-fail"], honest = fx["honest-pass"];
    if (/honeypot/i.test(label)) return fx["honeypot-fail"] ?? null;
    if (/lp.?trap/i.test(label)) return honest ? lpTrapFrom(honest) : null;
    if (/origin.*liar/i.test(label)) return liar ? liarVia(liar, "env_origin") : null;
    if (/gas.*liar/i.test(label)) return liar ? liarVia(liar, "env_gas_limit") : null;
    if (/liar/i.test(label)) return liar ?? null;
    if (/priority/i.test(label)) return honest ? mevTaxFrom(honest) : null;
    if (/honest|control/i.test(label)) return honest ?? null;
    return null;
  };
  for (const [hook, label] of Object.entries(dep.hookLabels)) {
    const base = byRole(label) ?? byRole(dep.hookKinds[hook] ?? "");
    if (!base) continue;
    const r = clone(base);
    r.hook = hook as Hex;
    r.chainId = dep.chainId;
    r.id = `${dep.chainId}:${hook}:${r.forkBlock}`;
    r.flags = decodeFlags(hook);
    const pool = dep.pools.find((p) => p.key.hooks.toLowerCase() === hook);
    if (pool && r.pool) {
      r.pool = { ...r.pool, ...pool.key, poolId: pool.poolId ?? r.pool.poolId, symbol0: "ETH", symbol1: dep.tokenSymbol };
    }
    reports.set(keyOf(dep.chainId, hook), r);
    log(`[mock-engine] ${label.padEnd(12)} ${hook} -> ${r.grade}`);
  }
  return reports;
}

const STEP_LABELS: Array<[ProbeStep["id"], string]> = [
  ["resolve", "Resolve hook and pool"],
  ["fork", "Fork chain at latest block"],
  ["flags", "Read hook permissions"],
  ["static", "Static checks"],
  ["quote", "Quote via V4Quoter"],
  ["trade", "Execute real trade"],
  ["variants", "Environment variants"],
  ["round_trip", "Buy then sell"],
  ["lp_exit", "Add then remove liquidity"],
  ["grade", "Grade"],
  ["sign", "Sign verdict"],
];

interface MockJob {
  id: string;
  chainId: number;
  hook: Hex;
  startedAt: number;
  report?: Report;
  error?: string;
  posting?: "pending" | "done" | "skipped";
}

const GRADE_ENUM = { PASS: 1, WARN: 2, FAIL: 3 } as const;

/**
 * Like the real engine after a probe: post the verdict to the local VerdictRegistry from the attester account
 * (anvil accounts are unlocked; local RPC only). Disable with MOCK_POST_VERDICTS=0.
 */
async function postVerdict(r: Report): Promise<Report["onchain"] | null> {
  const dep = deployment;
  if (process.env.MOCK_POST_VERDICTS === "0" || !dep?.verdictRegistry || r.chainId !== dep.chainId) return null;
  const rpc = process.env.SPAR_RPC_URL ?? (typeof dep.raw.rpcUrl === "string" ? dep.raw.rpcUrl : DEFAULT_RPC);
  assertLocalRpc(rpc);
  const { publicClient, walletClient, chain } = clients(rpc, dep.chainId);
  const attester = dep.attester ?? (await walletClient.getAddresses())[0];
  const registry = dep.verdictRegistry;
  if (!(await publicClient.readContract({ address: registry, abi: verdictRegistryAbi, functionName: "isAttester", args: [attester] }))) {
    log(`[mock-engine] ${attester} is not an attester on ${registry}; not posting`);
    return null;
  }
  const [code, stored, block] = await Promise.all([
    publicClient.getCode({ address: r.hook }),
    publicClient.readContract({ address: registry, abi: verdictRegistryAbi, functionName: "verdictOf", args: [BigInt(r.chainId), r.hook] }),
    publicClient.getBlockNumber(),
  ]);
  if (!code) return null;
  const now = BigInt(Math.floor(Date.now() / 1000));
  const hash = await walletClient.writeContract({
    address: registry,
    abi: verdictRegistryAbi,
    functionName: "post",
    args: [
      BigInt(r.chainId),
      r.hook,
      {
        grade: GRADE_ENUM[r.grade],
        maxGapBps: Math.min(r.maxGapBps, 65535),
        failedChecks: r.failedChecks,
        probedAt: now > stored.probedAt ? now : stored.probedAt + 1n,
        forkBlock: block,
        codehash: keccak256(code),
        reportHash: keccak256(toBytes(JSON.stringify(r))),
        attester,
        reportURI: `http://localhost:${PORT}/v1/reports/${r.chainId}/${r.hook.toLowerCase()}`,
      },
    ],
    account: attester,
    chain,
  });
  const rcpt = await publicClient.waitForTransactionReceipt({ hash });
  if (rcpt.status !== "success") throw new Error(`verdict post ${hash} reverted`);
  log(`[mock-engine] posted ${r.grade} for ${r.hook} (tx ${hash.slice(0, 10)}…)`);
  return { registry, registryChainId: r.chainId, txHash: hash };
}

function jobView(j: MockJob): ProbeJob {
  const elapsed = Date.now() - j.startedAt;
  const doneSteps = Math.min(STEP_LABELS.length, Math.floor((elapsed / PROBE_MS) * STEP_LABELS.length));
  const finished = elapsed >= PROBE_MS && j.posting !== "pending";
  const steps: ProbeStep[] = STEP_LABELS.map(([id, label], i) => ({
    id,
    label,
    status: finished ? (j.error && i === STEP_LABELS.length - 1 ? "error" : "done") : i < doneSteps ? "done" : i === doneSteps ? "running" : "pending",
  }));
  const status: ProbeJob["status"] = !finished ? (doneSteps === 0 ? "queued" : "running") : j.error ? "error" : "done";
  return {
    id: j.id,
    status,
    chainId: j.chainId,
    hook: j.hook,
    steps,
    ...(finished && j.report ? { report: { ...j.report, probedAt: new Date(j.startedAt + PROBE_MS).toISOString(), durationMs: PROBE_MS } } : {}),
    ...(finished && j.error ? { error: j.error } : {}),
  };
}

export function createMockEngine(reports = buildReports()) {
  const jobs = new Map<string, MockJob>();
  let seq = 0;

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*" });
    res.end(JSON.stringify(body));
  };
  const readBody = async (req: IncomingMessage) => {
    let s = "";
    for await (const c of req) s += c;
    return s ? JSON.parse(s) : {};
  };

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const p = url.pathname.split("/").filter(Boolean); // ["v1", ...]
      if (req.method === "OPTIONS") {
        res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET,POST" });
        return res.end();
      }
      if (p[0] !== "v1") return send(res, 404, { error: "not found" });

      if (req.method === "GET" && p[1] === "health") return send(res, 200, { ok: true, version: "mock-0.1.0", chains: [31337, 130, 8453, 1] });

      if (req.method === "POST" && p[1] === "probe" && p.length === 2) {
        const b = await readBody(req);
        if (!b.hook || !b.chainId) return send(res, 400, { error: "chainId and hook are required" });
        const r = reports.get(keyOf(b.chainId, b.hook));
        const id = `mock-${++seq}`;
        const job: MockJob = {
          id,
          chainId: Number(b.chainId),
          hook: b.hook,
          startedAt: Date.now(),
          ...(r ? { report: r, posting: "pending" as const } : { error: `mock engine has no fixture for ${b.hook} on chain ${b.chainId}` }),
        };
        jobs.set(id, job);
        if (r) {
          postVerdict(r)
            .then((onchain) => {
              if (onchain) job.report = { ...r, onchain };
              job.posting = onchain ? "done" : "skipped";
            })
            .catch((e) => {
              log(`[mock-engine] verdict post failed: ${(e as Error).message}`);
              job.posting = "skipped";
            });
        }
        return send(res, 202, { id });
      }

      if (req.method === "GET" && p[1] === "probe" && p[2]) {
        const j = jobs.get(p[2]);
        if (!j) return send(res, 404, { error: "no such job" });
        if (p[3] === "events") {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "access-control-allow-origin": "*" });
          const tick = setInterval(() => {
            const v = jobView(j);
            for (const s of v.steps.filter((s) => s.status !== "pending")) res.write(`event: step\ndata: ${JSON.stringify(s)}\n\n`);
            if (v.status === "done") res.write(`event: done\ndata: ${JSON.stringify(v.report)}\n\n`);
            if (v.status === "error") res.write(`event: error\ndata: ${JSON.stringify({ message: v.error })}\n\n`);
            if (v.status === "done" || v.status === "error") {
              clearInterval(tick);
              res.end();
            }
          }, 250);
          req.on("close", () => clearInterval(tick));
          return;
        }
        return send(res, 200, jobView(j));
      }

      if (req.method === "GET" && p[1] === "reports" && p.length === 4) {
        const r = reports.get(keyOf(p[2], p[3]));
        return r ? send(res, 200, r) : send(res, 404, { error: "no report for this hook" });
      }
      if (req.method === "GET" && p[1] === "reports" && p.length === 2) {
        const grade = url.searchParams.get("grade");
        const chainId = url.searchParams.get("chainId");
        const items = [...reports.values()]
          .filter((r) => (!grade || r.grade === grade) && (!chainId || String(r.chainId) === chainId))
          .map((r) => ({ id: r.id, chainId: r.chainId, hook: r.hook, grade: r.grade, maxGapBps: r.maxGapBps, summary: r.summary, probedAt: r.probedAt }));
        return send(res, 200, { items: items.slice(0, Number(url.searchParams.get("limit") ?? 50)) });
      }

      if (req.method === "GET" && p[1] === "verdicts" && p.length === 4) {
        const r = reports.get(keyOf(p[2], p[3]));
        if (!r) return send(res, 404, { error: "no verdict for this hook" });
        return send(res, 200, {
          chainId: r.chainId,
          hook: r.hook,
          grade: r.grade,
          maxGapBps: r.maxGapBps,
          failedChecks: r.failedChecks,
          probedAt: Math.floor(Date.parse(r.probedAt) / 1000),
          forkBlock: r.forkBlock,
          codehash: r.codehash,
          reportHash: "0x" + "00".repeat(32),
          attester: "0x0000000000000000000000000000000000000000",
          reportURI: `http://localhost:${PORT}/v1/reports/${r.chainId}/${r.hook}`,
          cleared: r.grade === "PASS",
          codehashMatches: true,
        });
      }

      if (req.method === "POST" && p[1] === "preflight") {
        const b = await readBody(req);
        if (!Array.isArray(b.hops)) return send(res, 400, { error: "hops must be an array" });
        const hops = b.hops.map((h: { poolKey: { hooks: Hex; fee: number } }) => {
          const hook = h.poolKey.hooks;
          const nv = needsVerdict(hook, Number(h.poolKey.fee));
          const r = reports.get(keyOf(b.chainId, hook));
          const grade = r?.grade ?? null;
          const cleared = !nv.needed || grade === "PASS";
          return {
            hook,
            needsVerdict: nv.needed,
            grade,
            cleared,
            ...(cleared ? {} : { reason: grade ? `grade ${grade}: ${r?.summary}` : "no verdict for this hook" }),
          };
        });
        return send(res, 200, { ok: hops.every((h: { cleared: boolean }) => h.cleared), hops });
      }

      if (req.method === "GET" && p[1] === "stats") {
        return send(res, 200, { chains: [], updatedAt: new Date().toISOString() });
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      return send(res, 500, { error: (e as Error).message });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("mock-engine/server.ts")) {
  createMockEngine().listen(PORT, () => console.error(`[mock-engine] Spar mock engine on http://localhost:${PORT}`));
}
