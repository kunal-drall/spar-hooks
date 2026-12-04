// Runs the Foundry probe harness (probe/harness) and parses its JSON output.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { getAddress } from "viem";
import type { Hex } from "../../specs/report.ts";
import { DATA_DIR, HARNESS_DIR } from "./config.ts";

export interface PoolKeyInput {
  currency0: Hex;
  currency1: Hex;
  fee: number;
  tickSpacing: number;
  hooks: Hex;
}

export interface HarnessRun {
  name: string;
  kind: "quote" | "trade";
  sender: Hex;
  origin: Hex;
  gasPrice: string;
  coinbase: Hex;
  gasLimit: string;
  zeroForOne: boolean;
  amountIn: string;
  ok: boolean;
  amountOut: string;
  revertData: Hex;
}

export interface HarnessLp {
  tickLower: number;
  tickUpper: number;
  liquidity: string;
  attempted: boolean;
  addOk?: boolean;
  addRevert?: Hex;
  paid0?: string;
  paid1?: string;
  removeOk?: boolean;
  removeRevert?: Hex;
  got0?: string;
  got1?: string;
}

export interface HarnessToken {
  native: boolean;
  symbolRaw?: Hex;
  decimalsRaw?: Hex;
}

export interface HarnessOutput {
  mode: "local" | "fork";
  chainId: number;
  block: number;
  timestamp: number;
  baseFee: string;
  tip: string;
  coinbase: Hex;
  manager: Hex;
  quoter: Hex;
  router: Hex;
  recipient: Hex;
  trader: Hex;
  hook: Hex;
  codehash: Hex;
  codeSize: number;
  poolId: Hex;
  key: PoolKeyInput;
  token0: HarnessToken;
  token1: HarnessToken;
  slot0: { sqrtPriceX96: string; tick: number; protocolFee: number; lpFee: number };
  liquidity: string;
  proxy: { implementation: Hex; beacon: Hex; admin: Hex; proxiable: Hex };
  code: Hex;
  amountIn?: string;
  tradeGas?: string;
  tradeGasUsed?: string;
  zeroForOne?: boolean;
  runs?: HarnessRun[];
  lp?: HarnessLp;
  error?: string;
}

export interface Disguise {
  trader: Hex;
  router: Hex;
  nonce: number;
}

/** A random-looking trader EOA (with a plausible nonce) and router address for one probe. */
export function newDisguise(): Disguise {
  const rnd = () => `0x${randomBytes(20).toString("hex")}` as Hex;
  return { trader: getAddress(rnd()), router: getAddress(rnd()), nonce: 5 + randomInt(400) };
}

export interface HarnessInput {
  mode: "local" | "fork";
  /** Local mode: which bait to deploy (LocalBaits.sol). */
  localHook?: string;
  rpc?: string;
  forkBlock?: number;
  poolManager?: Hex;
  quoter?: Hex;
  key?: PoolKeyInput;
  amountIn?: bigint;
  tipWei?: bigint;
  blockTime?: number;
  zeroForOne?: boolean;
  timeoutMs?: number;
  /** Fresh per-probe identities so a hook can't recognise the probe by address. */
  disguise?: Disguise;
  /** Runs inside the harness queue before forge; may return a local RPC URL to fork instead (warm anvil). */
  prepare?: () => Promise<string | null>;
}

// One harness at a time: keeps compiles from racing and keeps public RPC load low.
let queue: Promise<unknown> = Promise.resolve();

export function runHarness(
  input: HarnessInput,
  onLine?: (line: string) => void,
  onRun?: (run: HarnessRun) => void,
): Promise<HarnessOutput> {
  // One retry: a transient RPC failure or a concurrent forge in the same project can leave no output.
  const next = queue.then(() =>
    runOnce(input, onLine, onRun).catch((e) => {
      if (!String(e?.message ?? "").startsWith("harness produced no output")) throw e;
      return runOnce(input, onLine, onRun);
    }),
  );
  queue = next.catch(() => undefined);
  return next;
}

async function runOnce(
  input: HarnessInput,
  onLine?: (line: string) => void,
  onRun?: (run: HarnessRun) => void,
): Promise<HarnessOutput> {
  if (input.prepare) {
    const url = await input.prepare();
    if (url) input = { ...input, rpc: url, forkBlock: undefined };
  }
  const dir = join(DATA_DIR, "runs");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}.json`);
  const live = `${out}.runs.jsonl`;
  let liveOffset = 0;
  const drain = () => {
    if (!onRun || !existsSync(live)) return;
    const buf = readFileSync(live, "utf8");
    const end = buf.lastIndexOf("\n") + 1;
    for (const line of buf.slice(liveOffset, end).split("\n")) {
      if (!line.trim()) continue;
      try {
        onRun(JSON.parse(line));
      } catch {
        // partial line; picked up next time
      }
    }
    liveOffset = end;
  };
  const poll = onRun ? setInterval(drain, 250) : undefined;
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    SPAR_MODE: input.mode,
    SPAR_OUT: out,
    SPAR_RUNS_LOG: live,
    FOUNDRY_DISABLE_NIGHTLY_WARNING: "1",
  };
  if (input.tipWei !== undefined) env.SPAR_TIP_WEI = input.tipWei.toString();
  if (input.blockTime !== undefined) env.SPAR_BLOCK_TIME = String(input.blockTime);
  if (input.zeroForOne !== undefined) env.SPAR_ZERO_FOR_ONE = String(input.zeroForOne);
  if (input.amountIn !== undefined) env.SPAR_AMOUNT_IN = input.amountIn.toString();
  const d = input.disguise ?? newDisguise();
  env.SPAR_TRADER = d.trader;
  env.SPAR_ROUTER = d.router;
  env.SPAR_TRADER_NONCE = String(d.nonce);
  const args = ["test", "--root", HARNESS_DIR, "--match-contract", "SparProbe", "--match-test", "test_probe"];
  if (input.mode === "local") {
    env.SPAR_LOCAL_HOOK = input.localHook ?? "QuoteLiarHook";
  } else {
    if (!input.rpc || !input.key || !input.poolManager || !input.quoter) throw new Error("fork mode needs rpc, key, poolManager, quoter");
    env.SPAR_POOL_MANAGER = input.poolManager;
    env.SPAR_QUOTER = input.quoter;
    env.SPAR_CURRENCY0 = input.key.currency0;
    env.SPAR_CURRENCY1 = input.key.currency1;
    env.SPAR_FEE = String(input.key.fee);
    env.SPAR_TICK_SPACING = String(input.key.tickSpacing);
    env.SPAR_HOOK = input.key.hooks;
    args.push("--fork-url", input.rpc, "--fork-retries", "5", "--fork-retry-backoff", "1500");
    if (input.forkBlock !== undefined) args.push("--fork-block-number", String(input.forkBlock));
  }

  const { code, log } = await new Promise<{ code: number; log: string }>((resolve, reject) => {
    const child = spawn("forge", args, { env, cwd: HARNESS_DIR });
    let buf = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`harness timed out after ${(input.timeoutMs ?? 180_000) / 1000}s`));
    }, input.timeoutMs ?? 180_000);
    const onData = (d: Buffer) => {
      const s = d.toString();
      buf += s;
      if (onLine) for (const l of s.split("\n")) if (l.trim()) onLine(l);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (c) => {
      clearTimeout(timer);
      resolve({ code: c ?? 1, log: buf });
    });
  });

  if (poll) clearInterval(poll);
  drain();
  let parsed: HarnessOutput;
  try {
    parsed = JSON.parse(readFileSync(out, "utf8"));
  } catch {
    const tail = log.split("\n").filter((l) => l.trim()).slice(-12).join("\n");
    throw new Error(`harness produced no output (exit ${code}):\n${redact(tail)}`);
  } finally {
    rmSync(out, { force: true });
    rmSync(live, { force: true });
  }
  return parsed;
}

/** Strip anything that looks like an API key in an RPC URL before it reaches logs or API errors. */
export function redact(s: string): string {
  return s.replace(/(https?:\/\/[^\s/]+\/)([A-Za-z0-9_-]{16,})/g, "$1***").replace(/(key=)[^&\s]+/gi, "$1***");
}
