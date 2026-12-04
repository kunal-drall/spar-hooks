// spar check | serve | scan   (specs/api.md)
import { parseArgs } from "node:util";
import type { Hex } from "viem";
import { getChain, localDeployment } from "./config.ts";
import { describe, probe } from "./engine.ts";

const HELP = `spar: red team for Uniswap v4 hooks

  spar check <hook> --chain base [--pool <poolId>] [--json] [--rpc <url>] [--amount <raw>] [--no-post]
  spar check --local <BaitName> [--json]       in-memory pool (QuoteLiarHook, HonestFeeHook, OriginLiarHook,
                                              GasLiarHook, HoneypotHook, LPTrapHook, PriorityFeeHook)
  spar demo                                   probe every hook in contracts/deployments/31337.json on the
                                              local fork, post signed verdicts, compare with "expect"
  spar serve [--port 8787]
  spar scan --chain base --from research/targets.json [--limit 30]
`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      chain: { type: "string", default: "base" },
      pool: { type: "string" },
      json: { type: "boolean", default: false },
      rpc: { type: "string" },
      amount: { type: "string" },
      local: { type: "string" },
      "no-post": { type: "boolean", default: false },
      port: { type: "string", default: "8787" },
      from: { type: "string", default: "research/targets.json" },
      limit: { type: "string" },
      quiet: { type: "boolean", default: false },
      fresh: { type: "boolean", default: false },
    },
  });

  if (cmd === "check") {
    const hook = positionals[0] as Hex | undefined;
    if (!hook && !values.local) throw new Error("usage: spar check <hook> --chain <name>");
    const chain = getChain(values.chain!);
    const report = await probe(
      {
        chainId: chain.chainId,
        hook,
        poolId: values.pool as Hex | undefined,
        localHook: values.local,
        rpc: values.rpc,
        amountIn: values.amount ? BigInt(values.amount) : undefined,
        post: values["no-post"] ? false : undefined,
      },
      (e) => {
        if (values.json || values.quiet) return;
        if (e.type === "step" && e.step.status !== "pending") {
          process.stderr.write(`  [${e.step.status}] ${e.step.label}${e.step.detail ? `: ${e.step.detail}` : ""}\n`);
        }
      },
    );
    if (values.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else process.stdout.write(`${describe(report)}\n`);
    process.exitCode = report.grade === "FAIL" ? 2 : 0;
    return;
  }
  if (cmd === "demo") {
    const d = localDeployment();
    if (!d?.hooks) throw new Error("contracts/deployments/31337.json not found (run contracts/script/demo-local.sh)");
    let bad = 0;
    for (const h of d.hooks as any[]) {
      const r = await probe({ chainId: 31337, hook: h.address, poolId: h.poolId, post: !values["no-post"] });
      const ok = h.expect === r.grade || (h.expect === "PASS_OR_WARN" && r.grade !== "FAIL");
      if (!ok) bad++;
      process.stdout.write(
        `${ok ? "ok  " : "BAD "} ${h.name.padEnd(16)} ${r.grade.padEnd(4)} (expect ${h.expect}) gap ${String(r.maxGapBps).padStart(5)} bps  ${(r.durationMs / 1000).toFixed(1)}s  ${r.onchain?.txHash ? "posted" : "not posted"}\n      ${r.summary}\n`,
      );
    }
    process.exitCode = bad ? 2 : 0;
    return;
  }
  if (cmd === "serve") {
    const { serve } = await import("./server.ts");
    await serve(Number(values.port));
    return;
  }
  if (cmd === "scan") {
    const { scan } = await import("./scan.ts");
    await scan({ chain: values.chain!, from: values.from!, limit: values.limit ? Number(values.limit) : undefined, rpc: values.rpc, fresh: values.fresh });
    return;
  }
  process.stdout.write(HELP);
}

main().catch((e) => {
  process.stderr.write(`error: ${e?.message ?? e}\n`);
  process.exit(1);
});
