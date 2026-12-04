#!/usr/bin/env -S npx tsx
// Spar MCP server (stdio). Lets any MCP-capable agent vet Uniswap v4 hooks before it swaps.
//
//   claude mcp add spar -e SPAR_ENGINE_URL=http://localhost:8787 -- npx tsx /path/to/spar-hooks/agent/mcp/server.ts
//
// Env:
//   SPAR_ENGINE_URL    Spar engine API (default http://localhost:8787)
//   SPAR_RPC_URL       RPC of the local demo fork, for the on-chain GuardedSwap.preflight (default http://127.0.0.1:8545)
//   SPAR_GUARDED_SWAP  GuardedSwap address on that fork (default: read from contracts/deployments/31337.json)
//   SPAR_ONCHAIN=0     skip the on-chain GuardedSwap cross-check
//   SPAR_WEB_URL       web app base URL for report links (default http://localhost:5173)
import "../lib/env.ts";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { Hex } from "../../specs/report.ts";
import { clients, DEFAULT_RPC } from "../lib/chain.ts";
import { loadDeployments, REPO_ROOT } from "../lib/deployments.ts";
import { EngineClient } from "../lib/engine.ts";
import { checkHook, getVerdict, preflightRoute, type OnchainContext } from "../lib/tools.ts";

const engine = new EngineClient();
const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "a 0x-prefixed 20-byte address")
  .transform((s) => s as Hex);
const chainId = z
  .number()
  .int()
  .describe("EVM chain id of the pool: 130 Unichain, 8453 Base, 1 Ethereum, 1301 Unichain Sepolia, 31337 local demo fork");

/** On-chain GuardedSwap context for chains we have a local RPC for (the demo fork). */
function onchainContext(forChain: number): OnchainContext | undefined {
  if (process.env.SPAR_ONCHAIN === "0") return undefined;
  try {
    let guardedSwap = process.env.SPAR_GUARDED_SWAP as Hex | undefined;
    let id = forChain;
    if (!guardedSwap) {
      const dep = loadDeployments(forChain);
      if (!dep?.guardedSwap) return undefined;
      guardedSwap = dep.guardedSwap;
      id = dep.chainId;
    }
    if (id !== forChain) return undefined;
    const { publicClient } = clients(process.env.SPAR_RPC_URL ?? DEFAULT_RPC, forChain);
    return { publicClient, guardedSwap };
  } catch {
    return undefined;
  }
}

function reply(headline: string, data: unknown) {
  return { content: [{ type: "text" as const, text: `${headline}\n\n${JSON.stringify(data, null, 2)}` }] };
}

function failClosed(e: unknown) {
  const msg = (e as Error).message;
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text:
          `Spar check failed: ${msg}\n\n` +
          "Fail closed: treat every swap-touching hook on this route as unverified and do not swap through it. " +
          "Hookless pools and hooks without swap permissions are still safe to route.",
      },
    ],
  };
}

const server = new McpServer(
  { name: "spar", version: "0.1.0" },
  {
    instructions:
      "Spar red-teams Uniswap v4 hooks: it runs the same swap as a quote and as a real trade on a fork and catches hooks that quote one price and charge another, honeypots and LP traps. " +
      "Before you build, sign or send ANY Uniswap v4 swap (including a route from a quote API or aggregator), call spar_preflight_route with every hop of the route. " +
      "Never route through a FAIL hook. Route through a WARN hook only with the user's explicit consent. Re-check whenever a hook's code hash changes. " +
      "Execute through GuardedSwap so the refusal is enforced on-chain.",
  },
);

server.registerTool(
  "spar_preflight_route",
  {
    title: "Vet a Uniswap v4 route before swapping",
    description:
      "ALWAYS call this before executing, signing or recommending any Uniswap v4 swap, including routes returned by a quote API, an aggregator or your own pool search. " +
      "A v4 pool can carry a hook that charges one price to quotes and another to real trades (0x reported fills up to 50% below quote), blocks sells (honeypot) or traps liquidity. " +
      "Pass every hop of the route. For each hop Spar reports whether the hook needs a verdict (swap-touching flags or a dynamic fee), its grade (PASS/WARN/FAIL), " +
      "and whether Spar's GuardedSwap router would refuse it on-chain (HookNotCleared / HookCodeChanged) and why. Hooks Spar has never seen are probed automatically (up to a minute). " +
      "Rules: never route through a hop marked guardedSwapWouldRefuse or grade FAIL; route WARN only with explicit user consent (allowWarn=true); if decision is REFUSE, pick other pools and preflight again.",
    inputSchema: {
      chainId,
      hops: z
        .array(
          z.object({
            poolKey: z
              .object({
                currency0: address.describe("lower-sorted currency; 0x000...000 for native ETH"),
                currency1: address,
                fee: z.number().int().describe("pool fee in hundredths of a bip; 8388608 (0x800000) = dynamic fee set by the hook"),
                tickSpacing: z.number().int(),
                hooks: address.describe("hook contract address; 0x000...000 if the pool has no hook"),
              })
              .describe("the v4 PoolKey of this hop"),
            zeroForOne: z.boolean().default(true).describe("true if this hop swaps currency0 for currency1"),
          }),
        )
        .min(1)
        .describe("the route, in order"),
      allowWarn: z.boolean().default(false).describe("set true only after the user explicitly accepted WARN hooks"),
      probeMissing: z.boolean().default(true).describe("probe swap-touching hooks that have no verdict yet (slower, up to ~1 min per hook)"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ chainId, hops, allowWarn, probeMissing }) => {
    try {
      const r = await preflightRoute(engine, { chainId, hops, allowWarn, probeMissing }, { onchain: onchainContext(chainId) });
      const head = r.ok
        ? `${r.decision}: ${r.summary}`
        : `REFUSE: do not send this route. ${r.summary}`;
      return reply(head, r);
    } catch (e) {
      return failClosed(e);
    }
  },
);

server.registerTool(
  "spar_check_hook",
  {
    title: "Red-team a Uniswap v4 hook",
    description:
      "Run Spar's probe on one Uniswap v4 hook and wait for the verdict (usually under a minute). Use it before trading through a pool whose hook you have not vetted, " +
      "when spar_preflight_route reports a hook with no verdict, or when a hook's code changed. Spar forks the chain, executes the same swap as a V4Quoter quote and as a real trade, " +
      "then repeats the trade varying gas price, caller, tx.origin, coinbase and gas limit to find the signal a lying hook uses; it also does a buy-then-sell (honeypot) and add-then-remove liquidity (LP trap). " +
      "Returns grade (PASS/WARN/FAIL), a one-sentence summary, maxGapBps (how far real trades fell below the quote), the variant that exposed the hook, findings, and a report URL. " +
      "FAIL means do not route through this hook.",
    inputSchema: {
      chainId,
      hook: address.describe("the hook contract address (the `hooks` field of the PoolKey)"),
      poolId: z
        .string()
        .regex(/^0x[0-9a-fA-F]{64}$/)
        .optional()
        .describe("optional v4 PoolId to probe; defaults to the hook's most liquid pool"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ chainId, hook, poolId }) => {
    try {
      const v = await checkHook(engine, { chainId, hook, poolId: poolId as Hex | undefined });
      const head = "grade" in v ? `${v.grade} (${v.action}): ${v.summary}` : `${v.action}: ${v.advice}`;
      return reply(head, v);
    } catch (e) {
      return failClosed(e);
    }
  },
);

server.registerTool(
  "spar_get_verdict",
  {
    title: "Look up a hook's Spar verdict",
    description:
      "Fast lookup of the latest Spar verdict for a Uniswap v4 hook, without running a new probe: the on-chain verdict from Spar's VerdictRegistry " +
      "(grade, whether GuardedSwap considers it cleared, whether the hook's code hash still matches) and the latest full report. " +
      "If there is no verdict, or codehashMatches is false, call spar_check_hook before routing through the hook.",
    inputSchema: { chainId, hook: address.describe("the hook contract address") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ chainId, hook }) => {
    try {
      const v = await getVerdict(engine, { chainId, hook });
      const g = v.onchain?.grade ?? v.latestReport?.grade ?? "no verdict";
      return reply(`${g} (${v.action}): ${v.advice}`, v);
    } catch (e) {
      return failClosed(e);
    }
  },
);

server.registerResource(
  "hook-vetting-skill",
  "spar://skills/hook-vetting",
  { title: "hook-vetting skill", description: "How to vet every hop's hook before swapping on Uniswap v4", mimeType: "text/markdown" },
  async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "text/markdown", text: readFileSync(resolve(REPO_ROOT, "agent/skills/hook-vetting/SKILL.md"), "utf8") }],
  }),
);

await server.connect(new StdioServerTransport());
console.error(`[spar-mcp] ready (engine ${engine.baseUrl})`);
