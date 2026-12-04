// Read-only Uniswap Trading API check: get a /quote (with X-Agent-Info), list every v4 hop's hook on the
// route, and vet each one with Spar before anything would be signed. Never calls /swap.
//
//   UNISWAP_API_KEY=... npm run trading-api                       # 0.1 ETH -> USDC on Base
//   npm run trading-api -- --chain 130 --out 0x... --amount 0.5
//   npm run trading-api -- --fixture quote.json                   # parse a saved /quote response
//
// Route shape (research/trading-api.md): quote.route[][] items with type "v4-pool" carry hooks, fee,
// tickSpacing and tokenIn/tokenOut, enough to rebuild the PoolKey that GuardedSwap would check.
import "../lib/env.ts";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { getAddress, parseEther } from "viem";
import type { Hex } from "../../specs/report.ts";
import { EngineClient } from "../lib/engine.ts";
import { isZeroAddress, shortAddr } from "../lib/flags.ts";
import { preflightRoute, type RouteHopIn } from "../lib/tools.ts";
import * as ui from "./ui.ts";

const API = "https://trade-api.gateway.uniswap.org/v1";
const AGENT_INFO = JSON.stringify({ decision_origin: "autonomous", integration_name: "spar", version: "0.1.0" });
const ETH = "0x0000000000000000000000000000000000000000";
/** Default output token per chain (native USDC). Override with --out. */
const USDC: Record<number, string> = { 8453: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 1: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" };

const { values: argv } = parseArgs({
  options: {
    chain: { type: "string", default: "8453" },
    in: { type: "string", default: ETH },
    out: { type: "string" },
    amount: { type: "string", default: "0.1" },
    fixture: { type: "string" },
    "no-hooks-requote": { type: "boolean", default: false },
  },
});

interface V4PoolInRoute {
  type: "v4-pool";
  address: string; // poolId
  tokenIn: { address: string; symbol?: string };
  tokenOut: { address: string; symbol?: string };
  fee: string;
  tickSpacing: string | number;
  hooks: string;
  settleBeforeSwap?: boolean;
  amountIn?: string;
  amountOut?: string;
}

async function getQuote(chainId: number, tokenIn: string, tokenOut: string, amount: string, hooksOptions = "V4_HOOKS_INCLUSIVE") {
  const key = process.env.UNISWAP_API_KEY;
  if (!key) throw new Error("UNISWAP_API_KEY is not set (agent/.env). Use --fixture to parse a saved quote instead.");
  const res = await fetch(`${API}/quote`, {
    method: "POST",
    headers: { "x-api-key": key, "content-type": "application/json", accept: "application/json", "x-agent-info": AGENT_INFO },
    body: JSON.stringify({
      type: "EXACT_INPUT",
      amount,
      tokenInChainId: chainId,
      tokenOutChainId: chainId,
      tokenIn,
      tokenOut,
      swapper: "0x000000000000000000000000000000000000dEaD", // read-only quote; no user address
      protocols: ["V2", "V3", "V4"],
      routingPreference: "BEST_PRICE",
      hooksOptions,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const status = res.headers.get("x-agent-info-status");
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Trading API /quote ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
  return { body, agentInfoStatus: status };
}

function v4Hops(quote: { route?: unknown[][] }): V4PoolInRoute[][] {
  return (quote.route ?? []).map((path) => (path as Array<{ type: string }>).filter((p): p is V4PoolInRoute => p.type === "v4-pool"));
}

function toHop(p: V4PoolInRoute): RouteHopIn {
  const a = getAddress(p.tokenIn.address), b = getAddress(p.tokenOut.address);
  const [c0, c1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  return {
    poolKey: { currency0: c0 as Hex, currency1: c1 as Hex, fee: Number(p.fee), tickSpacing: Number(p.tickSpacing), hooks: getAddress(p.hooks) as Hex },
    zeroForOne: BigInt(a) < BigInt(b),
  };
}

async function main() {
  const chainId = Number(argv.chain);
  const tokenOut = argv.out ?? USDC[chainId];
  if (!tokenOut && !argv.fixture) throw new Error(`pass --out <token> for chain ${chainId}`);
  const amount = parseEther(argv.amount!).toString();

  ui.banner("SPAR · Trading API route check", `chain ${chainId} · read-only, no swap`);
  let resp: { routing?: string; quote?: { route?: unknown[][]; routeString?: string; output?: { amount: string } } };
  if (argv.fixture) {
    resp = JSON.parse(readFileSync(argv.fixture, "utf8"));
    ui.info(`${ui.dim("quote")}  from ${argv.fixture}`);
  } else {
    ui.step(`POST /quote ${argv.amount} ETH → ${shortAddr(tokenOut!)} with X-Agent-Info ${ui.dim(AGENT_INFO)}`);
    const q = await getQuote(chainId, argv.in!, tokenOut!, amount);
    resp = q.body;
    ui.info(`${ui.dim("x-agent-info-status")} ${q.agentInfoStatus ?? ui.green("(none: header accepted)")}`);
  }
  if (resp.routing !== "CLASSIC" || !resp.quote?.route) {
    ui.info(ui.yellow(`routing ${resp.routing ?? "?"}: no per-hop route in this quote, so its hooks can't be vetted. A Spar agent would not sign it.`));
    return;
  }
  ui.info(`${ui.dim("route")}  ${resp.quote.routeString ?? ""}`);

  const paths = v4Hops(resp.quote);
  const all = paths.flat();
  const hooked = all.filter((p) => !isZeroAddress(p.hooks));
  ui.step(`${all.length} v4 hop(s) on the route, ${hooked.length} with a hook`);
  for (const p of all) {
    ui.info(`  ${p.tokenIn.symbol ?? shortAddr(p.tokenIn.address)} → ${p.tokenOut.symbol ?? shortAddr(p.tokenOut.address)}  fee ${p.fee}  hook ${isZeroAddress(p.hooks) ? ui.dim("none") : shortAddr(p.hooks)}${p.settleBeforeSwap ? ui.yellow("  settleBeforeSwap") : ""}`);
  }
  if (!all.length) {
    ui.info(ui.dim("No v4 pools on this route; nothing for Spar to vet."));
    return;
  }

  const engine = new EngineClient();
  const verdicts = [];
  for (const path of paths.filter((p) => p.length)) {
    ui.tool("spar_preflight_route", `${path.length} hop(s)`);
    const r = await preflightRoute(engine, { chainId, hops: path.map(toHop) }, { onProgress: (m) => ui.info(ui.dim(`  ${m}`)) });
    verdicts.push(r);
    for (const h of r.hops) ui.info(`  hop ${h.index} ${isZeroAddress(h.hook) ? ui.dim("no hook") : shortAddr(h.hook)}  ${ui.gradeColor(h.grade)}  ${h.guardedSwapWouldRefuse ? ui.red(`refuse: ${h.reason}`) : ui.green(h.needsVerdict ? "cleared" : "no verdict needed")}`);
  }
  const ok = verdicts.every((v) => v.ok);
  ui.section("Decision");
  if (ok) ui.info(ui.green("Every hook on the route is cleared. The agent could call /swap, then check the calldata's PoolKeys match what it vetted."));
  else {
    ui.info(ui.red("At least one hook is not cleared. The agent does not sign this route."));
    if (!argv["no-hooks-requote"] && !argv.fixture) {
      ui.step("re-quote with hooksOptions V4_NO_HOOKS (the API can't exclude a single hook)");
      const q2 = await getQuote(chainId, argv.in!, tokenOut!, amount, "V4_NO_HOOKS");
      ui.info(`${ui.dim("route")}  ${q2.body.quote?.routeString ?? q2.body.routing}`);
    }
  }
}

main().catch((e) => {
  console.error(ui.red(`✗ ${(e as Error).message}`));
  process.exit(1);
});
