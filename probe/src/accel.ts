// Fork accelerator. Foundry fetches fork state one RPC call at a time, so a probe on a public RPC (~300 ms per call,
// ~150 calls) spends most of its time waiting. Instead: keep one anvil on :8546 forked at the probe block, ask the
// upstream RPC for the quote's access list in one call, prefetch those accounts and slots through anvil in parallel,
// then point forge at anvil, where every read is local. Any failure falls back to forking the upstream directly.
import { spawn, type ChildProcess } from "node:child_process";
import {
  createPublicClient,
  encodeFunctionData,
  encodePacked,
  getContractAddress,
  http,
  keccak256,
  parseAbi,
  toBytes,
  toHex,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { ChainConfig } from "./config.ts";
import type { PoolKeyInput } from "./harness.ts";
import { fastClient, poolIdOf } from "./resolve.ts";

const PORT = Number(process.env.SPAR_ACCEL_PORT ?? 8546);
const URL_LOCAL = `http://127.0.0.1:${PORT}`;
let anvil: ChildProcess | null = null;
let local: PublicClient | null = null;

const QUOTER_ABI = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }",
  "function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)",
]);

// Addresses the harness always touches (forge's default test contract, the router it deploys at nonce 1,
// makeAddr("spar.recipient"), the trader EOA, forge's default sender).
const TEST_CONTRACT = "0x7FA9385bE102ac3EAc297483Dd6233D62b3e1496" as Hex;
const HARNESS_ACCOUNTS: Hex[] = [
  TEST_CONTRACT,
  getContractAddress({ from: TEST_CONTRACT, nonce: 1n }),
  privateKeyToAccount(keccak256(toBytes("spar.recipient"))).address,
  "0x00000000000000000000000000000000000e0a01",
  "0x1804c8AB1F12E6bbf3894d4083f33e07309d1f38",
  "0x0000000000000000000000000000000000000000",
];
const ERC20_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function transfer(address, uint256) returns (bool)",
]);
// OP-stack predeploys forge reads when executing on Base/Unichain (L1Block, sequencer and fee vaults).
const OP_PREDEPLOYS: Hex[] = [
  "0x4200000000000000000000000000000000000015",
  "0x4200000000000000000000000000000000000011",
  "0x4200000000000000000000000000000000000019",
  "0x420000000000000000000000000000000000001a",
  "0x420000000000000000000000000000000000001b",
  "0x8453000000000000000000000000000000000001",
  "0x8453000000000000000000000000000000000002",
  "0x4e59b44847b379578588920ca78fbf26c0b4956c",
];
const HISTORY = "0x0000F90827F1C53a10cb7A02335B175320002935" as Hex; // EIP-2935 block hashes
const VM_ADDR = "0x7109709ECfa91a80626fF3989D68f67F5b1DD12D" as Hex;
const STATE_VIEW_ABI = parseAbi(["function getSlot0(bytes32) view returns (uint160, int24, uint24, uint24)"]);

/** PoolManager slots the LP-exit step touches: both ticks, their bitmap words, the router's position. */
function lpSlots(poolId: Hex, tick: number, ts: number, owner: Hex): Hex[] {
  const state = BigInt(keccak256(encodePacked(["bytes32", "uint256"], [poolId, 6n])));
  const floorDiv = (a: number, b: number) => Math.floor(a / b);
  const base = floorDiv(tick, ts) * ts;
  const minT = Math.ceil(-887272 / ts) * ts;
  const maxT = Math.floor(887272 / ts) * ts;
  const lo = Math.max(base - 10 * ts, minT);
  const hi = Math.min(base + 11 * ts, maxT);
  const out: Hex[] = [];
  const add3 = (slot: bigint) => {
    for (let i = 0n; i < 3n; i++) out.push(toHex(slot + i, { size: 32 }));
  };
  for (const t of [lo, hi]) {
    add3(BigInt(keccak256(encodePacked(["int256", "uint256"], [BigInt(t), state + 4n]))));
    const word = floorDiv(floorDiv(t, ts), 256);
    out.push(keccak256(encodePacked(["int256", "uint256"], [BigInt(word), state + 5n])));
  }
  const posKey = keccak256(encodePacked(["address", "int24", "int24", "bytes32"], [owner, lo, hi, `0x${"0".repeat(64)}`]));
  add3(BigInt(keccak256(encodePacked(["bytes32", "uint256"], [posKey, state + 6n]))));
  return out;
}

const PROXY_SLOTS: Hex[] = [
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50",
  "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103",
  "0xc5f16f0fcc639fa48a6947836d9850f504798523bf8c9a3a87d5876cf622bcf7",
];

export function accelEnabled(): boolean {
  return process.env.SPAR_ACCEL !== "0";
}

async function ready(c: PublicClient, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      await c.getChainId();
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  return false;
}

async function ensureAnvil(rpc: string, block: bigint): Promise<PublicClient> {
  if (!local) local = createPublicClient({ cacheTime: 0, transport: http(URL_LOCAL, { timeout: 60_000, retryCount: 0 }) }) as PublicClient;
  if (anvil && anvil.exitCode === null) {
    await local.request({ method: "anvil_reset" as any, params: [{ forking: { jsonRpcUrl: rpc, blockNumber: Number(block) } }] as any });
    return local;
  }
  anvil = spawn("anvil", ["--port", String(PORT), "--fork-url", rpc, "--fork-block-number", block.toString(), "--silent", "--fork-retry-backoff", "1500", "--retries", "10", "--compute-units-per-second", "250"], {
    stdio: "ignore",
  });
  anvil.unref(); // don't keep a CLI run alive; the exit hook below stops it
  anvil.on("exit", () => {
    anvil = null;
  });
  const kill = () => anvil?.kill("SIGTERM");
  process.once("exit", kill);
  process.once("SIGINT", () => {
    kill();
    process.exit(130);
  });
  process.once("SIGTERM", () => {
    kill();
    process.exit(143);
  });
  if (!(await ready(local, 15_000))) throw new Error(`anvil did not start on ${URL_LOCAL}`);
  return local;
}

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<unknown>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const x = items[i++];
        await fn(x).catch(() => undefined);
      }
    }),
  );
}

/** Returns a local RPC URL holding a warm fork of `chain` at `block`, or null to fork the upstream directly. */
export async function warmFork(
  chain: ChainConfig,
  block: bigint,
  key: PoolKeyInput,
  zeroForOne: boolean,
  amountIn: bigint,
  log?: (msg: string) => void,
  disguise?: { trader: Hex; router: Hex },
  /** Amount for the reverse-direction quote (what the buy returns), in the other token's units. */
  reverseAmount?: bigint,
): Promise<string | null> {
  if (!accelEnabled() || chain.local) return null;
  const t0 = Date.now();
  try {
    const up = fastClient(chain.forkRpc);
    const at = `0x${block.toString(16)}`;
    type AL = { address: Hex; storageKeys: Hex[] }[];
    const accessList = (call: { to: Hex; data: Hex; from?: Hex; gas?: Hex }): Promise<AL> =>
      up
        .request({ method: "eth_createAccessList" as any, params: [{ gas: "0x1c9c380", ...call }, at] as any })
        .then((r: any) => (r?.accessList ?? []) as AL)
        .catch(() => [] as AL);
    const extra: Hex[] = disguise ? [disguise.trader, disguise.router] : [];
    const routerAddr = disguise?.router ?? HARNESS_ACCOUNTS[1];
    const holders = [...HARNESS_ACCOUNTS.slice(1, 4), ...extra, chain.quoter, chain.poolManager];
    const tokens = [key.currency0, key.currency1].filter((t) => BigInt(t) !== 0n);
    const calls: { to: Hex; data: Hex; from?: Hex }[] = [
      // The quote in both directions (the round trip sells back what the buy returns).
      ...(
        [
          [zeroForOne, amountIn],
          [!zeroForOne, reverseAmount ?? 0n],
        ] as [boolean, bigint][]
      )
        .filter(([, a]) => a > 0n)
        .map(([z, a]) => ({
          to: chain.quoter,
          data: encodeFunctionData({
            abi: QUOTER_ABI,
            functionName: "quoteExactInputSingle",
            args: [{ poolKey: key, zeroForOne: z, exactAmount: a, hookData: "0x" }],
          }),
        })),
      // Token balance slots of every holder the harness funds or measures (layout-agnostic: ask the node).
      ...tokens.flatMap((t) => holders.map((h) => ({ to: t, data: encodeFunctionData({ abi: ERC20_ABI, functionName: "balanceOf", args: [h] }) }))),
      // Token metadata the report reads, and the transfer path settlement takes (from the PoolManager, which holds balance).
      ...tokens.flatMap((t) => [
        { to: t, data: encodeFunctionData({ abi: ERC20_ABI, functionName: "symbol" }) },
        { to: t, data: encodeFunctionData({ abi: ERC20_ABI, functionName: "decimals" }) },
        ...[routerAddr, disguise?.trader ?? HARNESS_ACCOUNTS[2]].map((to) => ({
          to: t,
          from: chain.poolManager,
          data: encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [to, 1n] }),
        })),
      ]),
    ];
    const [lists, slot0, header] = await Promise.all([
      Promise.all(calls.map(accessList)),
      up.readContract({ address: chain.stateView, abi: STATE_VIEW_ABI, functionName: "getSlot0", args: [poolIdOf(key)], blockNumber: block }).catch(() => null),
      up.getBlock({ blockNumber: block }).catch(() => null),
    ]);
    if (header?.miner) lists.push([{ address: header.miner, storageKeys: [] }]);
    if (slot0) lists.push([{ address: chain.poolManager, storageKeys: lpSlots(poolIdOf(key), Number(slot0[1]), key.tickSpacing, routerAddr) }]);
    // L1Block fields, block-hash history for the blocks the harness rolls to, the cheatcode "failed" slot.
    lists.push([{ address: OP_PREDEPLOYS[0], storageKeys: Array.from({ length: 9 }, (_, i) => toHex(i, { size: 32 })) }]);
    lists.push([{ address: HISTORY, storageKeys: Array.from({ length: 16 }, (_, i) => toHex((block + BigInt(i) - 3n) % 8191n, { size: 32 })) }]);
    lists.push([{ address: VM_ADDR, storageKeys: [toHex(toBytes("failed", { size: 32 }))] }]);
    // Upgradeability slots the harness reads on the hook.
    lists.push([{ address: key.hooks, storageKeys: [...PROXY_SLOTS] }]);
    const c = await ensureAnvil(chain.forkRpc, block);
    const accounts = new Set<string>(
      [chain.quoter, chain.poolManager, key.hooks, key.currency0, key.currency1, ...HARNESS_ACCOUNTS, ...extra, ...OP_PREDEPLOYS, HISTORY, VM_ADDR].map((a) =>
        a.toLowerCase(),
      ),
    );
    const slots: [Hex, Hex][] = [];
    for (const l of lists)
      for (const e of l) {
        accounts.add(e.address.toLowerCase());
        for (const s of e.storageKeys) slots.push([e.address, s]);
      }

    const acctList = [...accounts] as Hex[];
    // Stay polite to public RPCs: at most 400 slots per probe; forge fetches anything else lazily.
    slots.splice(400);
    // Prefetch is an optimisation: give it 25 s, then let forge fetch whatever is still missing.
    await Promise.race([
      (async () => {
        await pool(acctList, 8, (a) => Promise.all([c.getCode({ address: a }), c.getBalance({ address: a }), c.getTransactionCount({ address: a })]));
        await pool(slots, 8, ([a, s]) => c.getStorageAt({ address: a, slot: s }));
      })(),
      new Promise((r) => setTimeout(r, 25_000)),
    ]);
    log?.(`warm fork: ${acctList.length} accounts, ${slots.length} slots prefetched in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    return URL_LOCAL;
  } catch (e: any) {
    log?.(`warm fork unavailable (${String(e?.message ?? e).split("\n")[0]}); forking the RPC directly`);
    return null;
  }
}

export function stopAccel() {
  anvil?.kill("SIGTERM");
  anvil = null;
}
