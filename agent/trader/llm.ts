// LLM-driven Spar agent: Claude gets the intent, the hook-vetting skill and the same tools the MCP server
// exposes, plus a quote tool and a GuardedSwap execution tool, and decides which pool to trade on.
// Its only way to execute is GuardedSwap, so a wrong decision still can't route through an uncleared hook.
//
//   ANTHROPIC_API_KEY=... npm run trader -- --llm        (SPAR_LLM_MODEL overrides the model)
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { parseUnits } from "viem";
import { z } from "zod";
import { REPO_ROOT } from "../lib/deployments.ts";
import type { EngineClient } from "../lib/engine.ts";
import { shortAddr } from "../lib/flags.ts";
import { checkHook, getVerdict, preflightRoute } from "../lib/tools.ts";
import { feeLabel, fmt, gapBps, poolName, quote, swapGuarded, type Market, type Pool, type SparOutcome } from "./market.ts";
import * as ui from "./ui.ts";

export const MODEL = process.env.SPAR_LLM_MODEL ?? "claude-opus-5-5";

const skill = () =>
  readFileSync(resolve(REPO_ROOT, "agent/skills/hook-vetting/SKILL.md"), "utf8").replace(/^---[\s\S]*?---\s*/, "");

const json = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2);

export async function runLlmAgent(opts: { market: Market; engine: EngineClient; amountIn: bigint; pools: Pool[] }): Promise<SparOutcome> {
  const { market: m, engine, amountIn, pools } = opts;
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    ui.info(ui.yellow("ANTHROPIC_API_KEY is not set (agent/.env); trying other SDK credentials (ant auth login profile)."));
  }
  const client = new Anthropic();
  const byLetter = new Map(pools.map((p) => [p.letter, p]));
  const lastQuote = new Map<string, bigint>();
  let outcome: SparOutcome | null = null;
  const onchain = m.dep.guardedSwap ? { publicClient: m.publicClient, guardedSwap: m.dep.guardedSwap } : undefined;
  const poolOf = (letter: string) => {
    const p = byLetter.get(letter.trim().toUpperCase());
    if (!p) throw new Error(`unknown pool ${letter}; pools are ${[...byLetter.keys()].join(", ")}`);
    return p;
  };
  const guarded = <T,>(name: string, f: (input: T) => Promise<unknown>) => async (input: T) => {
    try {
      return json(await f(input));
    } catch (e) {
      ui.info(ui.red(`  ${name} error: ${(e as Error).message}`));
      return json({ error: (e as Error).message });
    }
  };

  const tools = [
    betaZodTool({
      name: "quote_pools",
      description: `Quote ${fmt(m, amountIn)} ETH -> ${m.symbol} on every ETH/${m.symbol} Uniswap v4 pool via the chain's V4Quoter. Returns each pool's letter, PoolKey (including its hook) and quoted output. A quote is a simulation: a hook can quote one price and charge another.`,
      inputSchema: z.object({}),
      run: guarded("quote_pools", async () => {
        ui.tool("quote_pools", "");
        const qs = await Promise.all(pools.map((p) => quote(m, p, amountIn)));
        for (const q of qs) if (q.amountOut !== null) lastQuote.set(q.pool.letter, q.amountOut);
        for (const q of qs) ui.info(ui.dim(`  ${q.pool.letter} ${shortAddr(q.pool.key.hooks)} ${feeLabel(q.pool.key.fee).padEnd(7)} ${q.amountOut === null ? "reverted" : fmt(m, q.amountOut)}`));
        return {
          chainId: m.chainId,
          amountInEth: fmt(m, amountIn),
          pools: qs.map((q) => ({ pool: q.pool.letter, poolKey: q.pool.key, quotedOut: q.amountOut === null ? null : fmt(m, q.amountOut, 6), error: q.error })),
        };
      }),
    }),
    betaZodTool({
      name: "spar_preflight_route",
      description:
        "ALWAYS call this before executing any swap. Vets every hop's hook with Spar and says whether GuardedSwap would refuse it on-chain (HookNotCleared / HookCodeChanged) and why. Never route through a refused hop or a FAIL grade.",
      inputSchema: z.object({
        hops: z.array(z.object({ pool: z.string().describe("pool letter from quote_pools"), zeroForOne: z.boolean().default(true) })).min(1),
        allowWarn: z.boolean().default(false).describe("only after the user explicitly accepted WARN hooks"),
      }),
      run: guarded("spar_preflight_route", async ({ hops, allowWarn }: { hops: Array<{ pool: string; zeroForOne: boolean }>; allowWarn: boolean }) => {
        ui.tool("spar_preflight_route", hops.map((h) => `pool ${h.pool}`).join(" → "));
        const r = await preflightRoute(engine, { chainId: m.chainId, hops: hops.map((h) => ({ poolKey: poolOf(h.pool).key, zeroForOne: h.zeroForOne })), allowWarn }, { onchain });
        for (const h of r.hops) {
          const p = poolOf(hops[h.index].pool);
          ui.info(`  ${poolName(p)}  ${ui.gradeColor(h.grade)}  ${h.guardedSwapWouldRefuse ? ui.red(`would refuse: ${h.refusal}`) : ui.green("cleared")}${h.maxGapBps ? ui.dim(`  gap ${h.maxGapBps} bps`) : ""}`);
        }
        return r;
      }),
    }),
    betaZodTool({
      name: "spar_check_hook",
      description: "Run Spar's probe on one hook (quote vs real trade on a fork, environment variants, buy-then-sell, add-then-remove liquidity) and return its grade, gap, exposing variant and findings.",
      inputSchema: z.object({ hook: z.string().regex(/^0x[0-9a-fA-F]{40}$/) }),
      run: guarded("spar_check_hook", async ({ hook }: { hook: string }) => {
        ui.tool("spar_check_hook", shortAddr(hook));
        const v = await checkHook(engine, { chainId: m.chainId, hook: hook as `0x${string}` });
        if ("grade" in v) {
          ui.info(`  ${ui.gradeColor(v.grade)}  ${ui.dim(v.summary)}`);
          if (v.exposingVariant) ui.info(ui.dim(`  exposed by ${v.exposingVariant.run}: "${v.exposingVariant.title}"`));
        }
        return v;
      }),
    }),
    betaZodTool({
      name: "spar_get_verdict",
      description: "Look up a hook's latest Spar verdict (on-chain registry plus latest report) without probing.",
      inputSchema: z.object({ hook: z.string().regex(/^0x[0-9a-fA-F]{40}$/) }),
      run: guarded("spar_get_verdict", async ({ hook }: { hook: string }) => {
        ui.tool("spar_get_verdict", shortAddr(hook));
        const v = await getVerdict(engine, { chainId: m.chainId, hook: hook as `0x${string}` });
        ui.info(`  ${ui.gradeColor(v.onchain?.grade ?? v.latestReport?.grade ?? null)}  ${ui.dim(v.action)}`);
        return v;
      }),
    }),
    betaZodTool({
      name: "swap_via_guarded_swap",
      description: `Execute the user's swap of ${fmt(m, amountIn)} ETH for ${m.symbol} on one pool through Spar's GuardedSwap router, which re-checks the hook's verdict and code hash on-chain and enforces min-out. This is your only way to trade. Call it once, after spar_preflight_route cleared the pool.`,
      inputSchema: z.object({
        pool: z.string().describe("pool letter"),
        minAmountOut: z.string().describe(`minimum ${m.symbol} to accept, as a decimal string; set it from that pool's quote minus at most 0.5%`),
        allowWarn: z.boolean().default(false),
      }),
      run: guarded("swap_via_guarded_swap", async ({ pool, minAmountOut, allowWarn }: { pool: string; minAmountOut: string; allowWarn: boolean }) => {
        if (outcome) throw new Error("the swap was already executed");
        const p = poolOf(pool);
        const minOut = parseUnits(minAmountOut, m.decimals);
        ui.tool("swap_via_guarded_swap", `pool ${p.letter}, min-out ${fmt(m, minOut)} ${m.symbol}${allowWarn ? ", allowWarn" : ""}`);
        const r = await swapGuarded(m, p, amountIn, minOut, { allowWarn });
        const quoted = lastQuote.get(p.letter) ?? (await quote(m, p, amountIn)).amountOut ?? r.received;
        outcome = { pool: p, quoted, result: r };
        ui.info(`  ${ui.dim("tx")} ${r.hash.slice(0, 18)}…  ${ui.dim("received")} ${ui.greenBold(fmt(m, r.received))} ${m.symbol}  ${ui.green(`gap ${gapBps(quoted, r.received)} bps`)}`);
        return { status: r.status, txHash: r.hash, received: fmt(m, r.received, 6), quoted: fmt(m, quoted, 6) };
      }),
    }),
  ];

  ui.section("3 · Spar agent (Claude)", `${MODEL} · Spar tools · GuardedSwap only`);
  const runner = client.beta.messages.toolRunner({
    model: MODEL,
    max_tokens: 16000,
    max_iterations: 14,
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "medium" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system:
      `You are an autonomous trading agent. You execute a user's swap on Uniswap v4 on chain ${m.chainId} (a local fork) with no human watching each trade. ` +
      "Get the best real execution, not the best-looking quote. Follow the hook-vetting skill below exactly. " +
      "Work quietly: no commentary between tool calls beyond a short reason when you skip a pool. When done, reply with two or three plain sentences: what you traded, where, and which pools you refused and why.\n\n" +
      `<skill name="hook-vetting">\n${skill()}\n</skill>`,
    messages: [{ role: "user", content: `Swap ${fmt(m, amountIn)} ETH for ${m.symbol} at the best price.` }],
    tools,
  });

  for await (const message of runner) {
    for (const block of message.content) {
      if (block.type === "thinking" && block.thinking.trim()) {
        ui.info(ui.dim(`  ∴ ${block.thinking.trim().replace(/\s+/g, " ").slice(0, 220)}`));
      } else if (block.type === "text" && block.text.trim()) {
        console.log(`  ${ui.cyan("claude")} ${block.text.trim().replace(/\n+/g, "\n         ")}`);
      }
    }
    if (message.stop_reason === "refusal") throw new Error("the model declined the request");
  }

  if (!outcome) throw new Error("Claude did not execute a swap (it may have refused every pool)");
  return outcome;
}
