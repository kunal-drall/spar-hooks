// New-hook watcher: polls PoolManager Initialize events and sends every new swap-touching hook to the
// Spar engine for a probe, logging the verdicts. Read-only: it only calls eth_getLogs / eth_blockNumber.
//
//   npm run watcher                                  # local demo fork (31337), from the deployment block
//   npm run watcher -- --chain 130 --once            # Unichain: scan recent pools once, then exit
//   npm run watcher -- --chain 8453 --lookback 5000  # Base
//   npm run watcher -- --chain 130 --no-probe        # just list new hooks and whether they need a verdict
//
// RPC: --rpc, else WATCH_RPC_<chainId>, else research/addresses.json (rpc.logs), else a public default.
// Probes of real hooks run on the engine's local fork; nothing is sent to any chain.
import "../lib/env.ts";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createPublicClient, getAddress, http, type Log } from "viem";
import type { Hex } from "../../specs/report.ts";
import { poolManagerAbi } from "../lib/abis.ts";
import { DEFAULT_RPC, localChain } from "../lib/chain.ts";
import { loadDeployments, REPO_ROOT } from "../lib/deployments.ts";
import { EngineClient } from "../lib/engine.ts";
import { DYNAMIC_FEE, decodeFlags, flagNames, isZeroAddress, needsVerdict, shortAddr } from "../lib/flags.ts";
import { compactReport } from "../lib/tools.ts";
import * as ui from "../trader/ui.ts";

const { values: argv } = parseArgs({
  options: {
    chain: { type: "string", default: "31337" },
    rpc: { type: "string" },
    lookback: { type: "string" }, // blocks before latest to start from (real chains)
    from: { type: "string" }, // explicit start block
    once: { type: "boolean", default: false },
    interval: { type: "string", default: "4000" },
    range: { type: "string" }, // max blocks per eth_getLogs
    "no-probe": { type: "boolean", default: false },
    json: { type: "boolean", default: false },
  },
});

const chainId = Number(argv.chain);
const PUBLIC_DEFAULTS: Record<number, { rpc: string; range: number }> = {
  130: { rpc: "https://unichain.gateway.tenderly.co", range: 50_000 },
  8453: { rpc: "https://base-rpc.publicnode.com", range: 50_000 },
  1: { rpc: "https://mainnet.gateway.tenderly.co", range: 50_000 },
  1301: { rpc: "https://sepolia.unichain.org", range: 1_000 },
};

function researchChain(id: number): Record<string, unknown> | null {
  const p = resolve(REPO_ROOT, "research/addresses.json");
  if (!existsSync(p)) return null;
  const j = JSON.parse(readFileSync(p, "utf8")) as { chains?: Record<string, Record<string, unknown>> };
  return j.chains?.[String(id)] ?? null;
}

function config() {
  if (chainId === 31337) {
    const dep = loadDeployments(31337);
    if (!dep) throw new Error("no local deployment (contracts/deployments/31337.json); start the demo fork or pass --chain");
    const rpc = argv.rpc ?? process.env.SPAR_RPC_URL ?? (typeof dep.raw.rpcUrl === "string" ? dep.raw.rpcUrl : DEFAULT_RPC);
    return { rpc, poolManager: dep.poolManager, range: Number(argv.range ?? 10_000), start: argv.from ? BigInt(argv.from) : dep.startBlock !== undefined ? BigInt(dep.startBlock) : null, labels: dep.hookLabels };
  }
  const rc = researchChain(chainId);
  const poolManager = (rc?.poolManager as Hex | undefined) ?? null;
  if (!poolManager) throw new Error(`no PoolManager address for chain ${chainId} in research/addresses.json`);
  const rcRpc = (rc?.rpc as { logs?: string } | undefined)?.logs;
  const rpc = argv.rpc ?? process.env[`WATCH_RPC_${chainId}`] ?? rcRpc ?? PUBLIC_DEFAULTS[chainId]?.rpc;
  if (!rpc) throw new Error(`no RPC for chain ${chainId}; pass --rpc or set WATCH_RPC_${chainId}`);
  return { rpc, poolManager: getAddress(poolManager) as Hex, range: Number(argv.range ?? PUBLIC_DEFAULTS[chainId]?.range ?? 1_000), start: argv.from ? BigInt(argv.from) : null, labels: {} as Record<string, string> };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const cfg = config();
  const client = createPublicClient({ chain: localChain(chainId, cfg.rpc), transport: http(cfg.rpc, { retryCount: 4, retryDelay: 1_500, timeout: 30_000 }) });
  const engine = new EngineClient();
  const live = await client.getChainId();
  if (live !== chainId) throw new Error(`RPC ${new URL(cfg.rpc).host} is chain ${live}, expected ${chainId}`);
  const latest = await client.getBlockNumber();
  let cursor = cfg.start ?? (latest > BigInt(argv.lookback ?? 2_000) ? latest - BigInt(argv.lookback ?? 2_000) : 0n);
  const probe = !argv["no-probe"];
  if (probe) await engine.health().catch(() => ui.info(ui.yellow(`engine ${engine.baseUrl} is not answering; probes will be retried as hooks appear`)));

  if (!argv.json) {
    ui.banner("SPAR · new-hook watcher", `chain ${chainId} · ${new URL(cfg.rpc).host}`);
    ui.info(`${ui.dim("PoolManager")} ${cfg.poolManager}   ${ui.dim("from block")} ${cursor}   ${ui.dim("engine")} ${probe ? engine.baseUrl : "off"}`);
  }

  const seen = new Set<string>();
  const queue: Array<{ hook: Hex; poolId: Hex }> = [];
  const initEvent = poolManagerAbi.find((x) => x.type === "event" && x.name === "Initialize")!;
  const stats = { pools: 0, hooks: 0, probed: 0, PASS: 0, WARN: 0, FAIL: 0, errors: 0 };

  const handle = (log: Log) => {
    const a = (log as unknown as { args: { id: Hex; currency0: Hex; currency1: Hex; fee: number; tickSpacing: number; hooks: Hex } }).args;
    stats.pools++;
    if (isZeroAddress(a.hooks)) return;
    const key = a.hooks.toLowerCase();
    const nv = needsVerdict(a.hooks, Number(a.fee));
    const label = cfg.labels[key] ? ` ${cfg.labels[key]}` : "";
    if (argv.json) {
      console.log(JSON.stringify({ event: "pool", chainId, block: Number(log.blockNumber), poolId: a.id, hook: a.hooks, fee: Number(a.fee), flags: flagNames(decodeFlags(a.hooks)), needsVerdict: nv.needed }));
    } else {
      const fee = Number(a.fee) === DYNAMIC_FEE ? "dynamic" : `${Number(a.fee) / 10_000}%`;
      ui.step(`${ui.dim(`#${log.blockNumber}`)} pool ${a.id.slice(0, 10)}… hook ${shortAddr(a.hooks)}${ui.dim(label)} ${ui.dim(fee)} ${nv.needed ? ui.yellow("needs verdict") : ui.dim(`skip: ${nv.why}`)} ${ui.dim(flagNames(decodeFlags(a.hooks)).join(","))}`);
    }
    if (!nv.needed || seen.has(key)) return;
    seen.add(key);
    stats.hooks++;
    if (probe) queue.push({ hook: a.hooks, poolId: a.id });
  };

  const drain = async () => {
    while (queue.length) {
      const { hook, poolId } = queue.shift()!;
      try {
        const r = compactReport(await engine.probe(chainId, hook, poolId));
        stats.probed++;
        stats[r.grade]++;
        if (argv.json) console.log(JSON.stringify({ event: "verdict", chainId, hook, grade: r.grade, maxGapBps: r.maxGapBps, summary: r.summary, exposingVariant: r.exposingVariant?.run ?? null }));
        else {
          ui.info(`  ${ui.gradeColor(r.grade)} ${shortAddr(hook)}  ${ui.dim(`gap ${r.maxGapBps} bps`)}  ${r.summary}`);
          if (r.exposingVariant) ui.info(ui.dim(`       exposed by ${r.exposingVariant.run}: ${r.exposingVariant.title}`));
        }
      } catch (e) {
        stats.errors++;
        if (argv.json) console.log(JSON.stringify({ event: "error", chainId, hook, error: (e as Error).message }));
        else ui.info(`  ${ui.red("error")} ${shortAddr(hook)} ${ui.dim((e as Error).message)}`);
      }
    }
  };

  for (;;) {
    const head = await client.getBlockNumber();
    while (cursor <= head) {
      const to = cursor + BigInt(cfg.range) - 1n < head ? cursor + BigInt(cfg.range) - 1n : head;
      const logs = await client.getLogs({ address: cfg.poolManager, event: initEvent, fromBlock: cursor, toBlock: to });
      for (const l of logs) handle(l as Log);
      cursor = to + 1n;
      if (chainId !== 31337) await sleep(250); // be polite to public RPCs
    }
    await drain();
    if (argv.once) break;
    await sleep(Number(argv.interval));
  }

  if (!argv.json) {
    ui.section("Summary", `chain ${chainId}`);
    ui.info(`${stats.pools} pools initialized, ${stats.hooks} new swap-touching hooks, ${stats.probed} probed: ${ui.green(`${stats.PASS} PASS`)} · ${ui.yellow(`${stats.WARN} WARN`)} · ${ui.red(`${stats.FAIL} FAIL`)}${stats.errors ? ` · ${stats.errors} errors` : ""}`);
  } else {
    console.log(JSON.stringify({ event: "summary", chainId, ...stats }));
  }
}

main().catch((e) => {
  console.error(ui.red(`✗ ${(e as Error).message}`));
  process.exit(1);
});
