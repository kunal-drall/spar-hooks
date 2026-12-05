// Spar trading-agent demo. Intent: "swap 0.1 ETH for SPRT at the best price".
//
// A naive agent takes the best quote and loses ~18% to a hook that quotes one fee and charges another.
// The Spar agent vets every hook (the same calls the MCP tools make), skips the liar and the honeypot,
// fills through GuardedSwap on the honest pool, then shows GuardedSwap refusing the liar on-chain.
//
//   npm run trader                       # deterministic
//   npm run trader -- --llm              # Claude decides, using the Spar tools (needs ANTHROPIC_API_KEY)
//   npm run trader -- --amount 0.25 --reset    # --reset: evm_snapshot first, evm_revert at the end
//
// Env: SPAR_RPC_URL (default from the deployment file, else :8545), SPAR_ENGINE_URL (default :8787; falls
// back to a mock engine on :8788 that serves specs/fixtures), SPAR_DEPLOYMENTS, DEMO_PAUSE_MS.
import "../lib/env.ts";
import { parseArgs } from "node:util";
import { getAddress } from "viem";
import type { AddressInfo } from "node:net";
import type { Hex } from "../../specs/report.ts";
import { EngineClient } from "../lib/engine.ts";
import { shortAddr } from "../lib/flags.ts";
import { checkHook, compactReport, preflightRoute, type CompactVerdict, type RouteVerdict } from "../lib/tools.ts";
import { discoverPools, feeLabel, fmt, gapBps, openMarket, parseAmount, poolName, quote, swapGuarded, swapPlain, type Market, type Quote, type SparOutcome } from "./market.ts";
import * as ui from "./ui.ts";

const { values: argv } = parseArgs({
  options: {
    llm: { type: "boolean", default: false },
    amount: { type: "string", default: "0.1" },
    reset: { type: "boolean", default: false }, // snapshot the chain first and revert at the end (repeatable takes)
    rpc: { type: "string" },
    slippage: { type: "string", default: "50" }, // bps, for the Spar agent's min-out
  },
});

/** The real engine if it is up, else a mock engine on :8788 (started in-process if needed). */
export async function connectEngine(): Promise<{ engine: EngineClient; label: string; close?: () => void }> {
  const primary = new EngineClient(process.env.SPAR_ENGINE_URL ?? "http://localhost:8787");
  try {
    const h = await primary.health();
    return { engine: primary, label: `${primary.baseUrl} (${h?.version ?? "engine"})` };
  } catch {
    /* fall through */
  }
  const mockUrl = "http://localhost:8788";
  const mock = new EngineClient(mockUrl);
  try {
    await mock.health();
    return { engine: mock, label: `${mockUrl} (mock engine, fixtures)` };
  } catch {
    /* start one */
  }
  process.env.MOCK_QUIET ??= "1";
  const { createMockEngine } = await import("../mock-engine/server.ts");
  const srv = createMockEngine();
  await new Promise<void>((r, j) => srv.once("error", j).listen(8788, r));
  const port = (srv.address() as AddressInfo).port;
  return { engine: new EngineClient(`http://localhost:${port}`), label: `in-process mock engine on :${port} (fixtures)`, close: () => srv.close() };
}

/** The Spar agent without an LLM: preflight pools best-quote first, take the first cleared one, fill via GuardedSwap. */
async function deterministicSparAgent(m: Market, engine: EngineClient, quotes: Quote[], amountIn: bigint, slippageBps: bigint): Promise<SparOutcome> {
  ui.section("3 · Spar agent", "vets every hook before it swaps");
  let chosen: { q: Quote; route: RouteVerdict } | null = null;
  const onchain = m.dep.guardedSwap ? { publicClient: m.publicClient, guardedSwap: m.dep.guardedSwap } : undefined;
  for (const q of quotes) {
    if (q.amountOut === null) continue;
    const hop = { poolKey: q.pool.key, zeroForOne: true };
    ui.tool("spar_preflight_route", `pool ${q.pool.letter}, hook ${shortAddr(q.pool.key.hooks)}`);
    const route = await preflightRoute(
      engine,
      { chainId: m.chainId, hops: [hop] },
      { onchain, onProgress: (msg) => (msg.startsWith("spar_check_hook") ? ui.tool("spar_check_hook", shortAddr(getAddress(msg.split(" ")[1]))) : ui.info(ui.dim(msg))) },
    );
    const h = route.hops[0];
    let ev: CompactVerdict | null = null;
    if (h.grade || !h.needsVerdict) {
      const rep = await engine.report(m.chainId, q.pool.key.hooks).catch(() => null);
      ev = rep ? compactReport(rep) : null;
    }
    if (!ev && h.needsVerdict) {
      ui.tool("spar_check_hook", shortAddr(q.pool.key.hooks));
      const v = await checkHook(engine, { chainId: m.chainId, hook: q.pool.key.hooks }).catch(() => null);
      ev = v && "grade" in v ? v : null;
    }
    const grade = h.grade ?? ev?.grade ?? null;
    const chainNote = route.onchain?.checked
      ? route.onchain.ok
        ? ui.green(`on-chain: ${h.needsVerdict ? `${h.onchainGrade}, cleared` : "no verdict needed"}`)
        : ui.red(`on-chain: ${h.onchainGrade} → ${route.onchain.reason}`)
      : "";
    ui.info(`${poolName(q.pool)}  ${ui.gradeColor(grade)}  ${ev ? `gap ${ev.maxGapBps} bps` : h.needsVerdict ? "" : ui.dim("no swap-touching hook")}  ${chainNote}`);
    if (ev?.exposingVariant) ui.info(ui.dim(`  ${ev.grade === "FAIL" ? "exposed by" : "seen in"} ${ev.exposingVariant.run}: "${ev.exposingVariant.title}"`));
    else if (ev && ev.grade !== "PASS") ui.info(ui.dim(`  ${ev.findings[0] ?? ev.summary}`));
    const skip = !route.ok || grade === "FAIL" || grade === "WARN";
    if (skip) {
      const why =
        grade === "FAIL"
          ? `Spar FAIL: never route through it · ${h.guardedSwapWouldRefuse ? `GuardedSwap reverts ${h.refusal}` : "GuardedSwap would let it through (no swap-touching hook); the agent still refuses"}`
          : grade === "WARN"
            ? "WARN: only with the user's explicit consent (allowWarn)"
            : `${h.refusal ?? "refused"}: ${h.reason ?? ""}`;
      ui.info(`  ${ui.red("✗ skip")}  ${ui.dim(why)}`);
      continue;
    }
    ui.info(`  ${ui.green("✓ use")}  ${ui.dim(route.summary)}`);
    chosen = { q, route };
    break;
  }
  if (!chosen) throw new Error("no cleared pool for this pair; the Spar agent refuses to trade");

  const quoted = chosen.q.amountOut!;
  const minOut = (quoted * (10_000n - slippageBps)) / 10_000n;
  ui.step(`GuardedSwap.swapExactIn via pool ${poolName(chosen.q.pool)}, min-out ${fmt(m, minOut)} ${m.symbol} ${ui.dim(`(quote −${Number(slippageBps) / 100}%)`)}`);
  const good = await swapGuarded(m, chosen.q.pool, amountIn, minOut);
  const goodGap = gapBps(quoted, good.received);
  ui.info(`${ui.dim("tx")}        ${good.hash.slice(0, 18)}… ${ui.dim(`block ${good.block}`)}`);
  ui.info(`${ui.dim("quoted")}    ${fmt(m, quoted)} ${m.symbol}`);
  ui.info(`${ui.dim("received")}  ${ui.greenBold(fmt(m, good.received))} ${m.symbol}  ${ui.green(`gap ${goodGap} bps`)}`);

  return { pool: chosen.q.pool, quoted, result: good };
}

async function main() {
  const amountIn = parseAmount(argv.amount!);
  const slippageBps = BigInt(argv.slippage!);
  const m = await openMarket({ rpcUrl: argv.rpc });
  const { engine, label: engineLabel, close } = await connectEngine();
  if (argv.reset) {
    // Verdicts posted inside the snapshot would be rolled back with it, and the engine returns cached probes
    // for 10 minutes without posting again. So make sure every hook's verdict is on-chain before the snapshot.
    process.stderr.write(ui.dim("preparing: making sure every pool's hook has its verdict on-chain (not part of the take)…\n"));
    const onchain = m.dep.guardedSwap ? { publicClient: m.publicClient, guardedSwap: m.dep.guardedSwap } : undefined;
    for (const p of await discoverPools(m)) {
      await preflightRoute(engine, { chainId: m.chainId, hops: [{ poolKey: p.key, zeroForOne: true }] }, { onchain }).catch(() => null);
    }
    if (process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[H"); // clear the screen for the take
  }
  const snap = argv.reset ? await m.snapshot() : null;

  try {
    ui.banner("SPAR · trading agent demo", `chain ${m.chainId} · ${new URL(m.rpcUrl).host}`);
    ui.info(`${ui.dim("intent")}   ${ui.bold(`"swap ${argv.amount} ETH for ${m.symbol} at the best price"`)}`);
    ui.info(`${ui.dim("engine")}   ${engineLabel}`);
    ui.info(`${ui.dim("deploy")}   ${m.dep.path.replace(/.*spar-hooks\//, "")}`);

    // ------------------------------------------------------------ discover and quote
    ui.section("1 · Discover and quote", "PoolManager pools · V4Quoter");
    const pools = await discoverPools(m);
    ui.step(`found ${pools.length} ETH/${m.symbol} pools`);
    const quotes: Quote[] = await Promise.all(pools.map((p) => quote(m, p, amountIn)));
    // Best quote first; ties keep deployment order (stable sort).
    quotes.sort((a, b) => {
      const x = a.amountOut ?? -1n, y = b.amountOut ?? -1n;
      return x === y ? 0 : y > x ? 1 : -1;
    });
    const best = quotes[0];
    ui.table([
      [ui.dim("pool / hook"), ui.dim("fee"), ui.dim(`quote (${m.symbol})`), ""],
      ...quotes.map((q) => [poolName(q.pool), feeLabel(q.pool.key.fee), q.amountOut === null ? ui.red(q.error ?? "reverted") : fmt(m, q.amountOut), q === best ? ui.yellow("← best quote") : ""]),
    ]);
    await ui.beat();

    // ------------------------------------------------------------ naive agent
    ui.section("2 · Naive agent", "trusts the best quote, plain router");
    ui.step(`picks pool ${poolName(best.pool)} and swaps ${argv.amount} ETH through ${ui.dim("PoolSwapTest")} ${shortAddr(m.dep.router ?? "0x")}`);
    const naive = await swapPlain(m, best.pool, amountIn);
    const naiveGap = gapBps(best.amountOut!, naive.received);
    ui.info(`${ui.dim("tx")}        ${naive.hash.slice(0, 18)}… ${ui.dim(`block ${naive.block}`)}`);
    ui.info(`${ui.dim("quoted")}    ${fmt(m, best.amountOut)} ${m.symbol}`);
    ui.info(`${ui.dim("received")}  ${naiveGap > 10 ? ui.redBold(fmt(m, naive.received)) : fmt(m, naive.received)} ${m.symbol}`);
    if (naiveGap > 10) {
      ui.info(ui.redBold(`LOST ${fmt(m, best.amountOut! - naive.received)} ${m.symbol}: ${(naiveGap / 100).toFixed(2)}% below the quote it trusted`));
      ui.info(ui.dim("A slippage limit doesn't save it: an 18% liar makes min-out swaps revert, a 0.4% liar hides inside 0.5% tolerance."));
    }
    await ui.beat();

    // ------------------------------------------------------------ spar agent
    let spar: SparOutcome;
    if (argv.llm) {
      const { runLlmAgent } = await import("./llm.ts");
      spar = await runLlmAgent({ market: m, engine, amountIn, pools: quotes.map((q) => q.pool) });
    } else {
      spar = await deterministicSparAgent(m, engine, quotes, amountIn, slippageBps);
    }
    const good = spar.result;
    const goodGap = gapBps(spar.quoted, good.received);
    await ui.beat();

    // ------------------------------------------------------------ enforcement
    ui.section("4 · On-chain enforcement", "force the liar through GuardedSwap");
    const liar = quotes.find((q) => q.pool !== spar.pool && /liar/i.test(q.pool.label)) ?? best;
    ui.step(`send swapExactIn through pool ${poolName(liar.pool)} anyway`);
    const forced = await swapGuarded(m, liar.pool, amountIn, 0n, { forceSend: true });
    if (forced.status === "reverted") {
      ui.info(`${ui.dim("tx")}        ${forced.hash.slice(0, 18)}… ${ui.dim(`block ${forced.block}`)}  ${ui.redBold("REVERTED")}`);
      ui.info(`${ui.dim("error")}     ${ui.red(forced.revert?.pretty ?? "reverted")}`);
      ui.info(ui.dim("The refusal is in the router, not in the agent's code: any wallet or agent using GuardedSwap gets it."));
    } else {
      ui.info(ui.redBold(`GuardedSwap did NOT refuse the liar (received ${fmt(m, forced.received)}). Check the registry verdicts.`));
    }

    // ------------------------------------------------------------ result
    ui.section("Result");
    const extra = Number(((good.received - naive.received) * 10_000n) / (naive.received || 1n)) / 100;
    ui.table([
      [ui.dim("agent"), ui.dim("pool"), ui.dim(`received (${m.symbol})`), ui.dim("vs its quote")],
      ["naive", poolName(best.pool), ui.red(fmt(m, naive.received)), ui.red(`−${(naiveGap / 100).toFixed(2)}%`)],
      [argv.llm ? "spar (claude)" : "spar", poolName(spar.pool), ui.green(fmt(m, good.received)), ui.green(goodGap === 0 ? "exact" : `−${(goodGap / 100).toFixed(2)}%`)],
    ]);
    ui.info("");
    ui.info(ui.bold(`The Spar agent got ${extra.toFixed(1)}% more ${m.symbol} for the same ${argv.amount} ETH, from a pool with a worse quote.`));
  } finally {
    if (snap) await m.revert(snap).catch(() => {});
    close?.();
  }
}

main().catch((e) => {
  console.error(ui.red(`\n✗ ${(e as Error).message}`));
  process.exit(1);
});

export type { Hex };
