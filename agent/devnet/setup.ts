// Agent-stream test chain: a plain anvil on :8547 with Uniswap v4, the bait hooks, VerdictRegistry and
// GuardedSwap, laid out like the team's demo fork (contracts/script/demo-local.sh) so the trader can be
// tested before that fork exists. Uses anvil's unlocked dev accounts; no keys involved.
//
//   anvil --port 8547 --silent &           # chain id 31337
//   (cd agent/devnet && forge build)
//   npx tsx agent/devnet/setup.ts          # writes agent/devnet/deployments/31337.json
//   SPAR_POST_VERDICTS=1 ...               # also post verdicts now (default: leave the registry empty,
//                                          # like demo-local.sh; the engine posts them after probing)
//
// Hooks are placed at the same addresses as specs/fixtures so the mock engine's reports line up.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createTestClient, encodeAbiParameters, getAddress, http, keccak256, maxUint256, parseEther, type Abi } from "viem";
import type { Hex } from "../../specs/report.ts";
import { erc20Abi, poolManagerAbi, poolModifyLiquidityTestAbi, verdictRegistryAbi } from "../lib/abis.ts";
import { assertLocalRpc, clients } from "../lib/chain.ts";
import { DYNAMIC_FEE } from "../lib/flags.ts";

const here = dirname(fileURLToPath(import.meta.url));
const RPC = process.env.DEVNET_RPC_URL ?? "http://127.0.0.1:8547";
const CHAIN_ID = 31337;
assertLocalRpc(RPC);

const { chain, publicClient: pub, walletClient: wallet } = clients(RPC, CHAIN_ID);
const test = createTestClient({ chain, mode: "anvil", transport: http(RPC) });

const ETH = "0x0000000000000000000000000000000000000000" as Hex;
const HOOK_AT = {
  quoteLiar: "0x1111000000000000000000000000000000000080", // BEFORE_SWAP
  honest: "0x2222000000000000000000000000000000000080", // BEFORE_SWAP
  honeypot: "0x3333000000000000000000000000000000000080", // BEFORE_SWAP
  lpTrap: "0x4444000000000000000000000000000000000200", // BEFORE_REMOVE_LIQUIDITY
} as const satisfies Record<string, Hex>;

function artifact(file: string, name: string): { abi: Abi; bytecode: Hex } {
  const a = JSON.parse(readFileSync(resolve(here, "out", file, `${name}.json`), "utf8"));
  return { abi: a.abi, bytecode: a.bytecode.object };
}

const [deployer] = await wallet.getAddresses();

async function send(hash: Hex) {
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`tx ${hash} reverted`);
  return r;
}

async function deploy(file: string, name: string, args: unknown[] = []): Promise<Hex> {
  const { abi, bytecode } = artifact(file, name);
  const r = await send(await wallet.deployContract({ abi, bytecode, args, account: deployer, chain }));
  return getAddress(r.contractAddress!) as Hex;
}

/** Deploy a hook anywhere, then copy its runtime code (immutables included) to an address with the right flag bits. */
async function deployHookAt(target: Hex, file: string, name: string, args: unknown[]): Promise<Hex> {
  const tmp = await deploy(file, name, args);
  const code = await pub.getCode({ address: tmp });
  await test.setCode({ address: target, bytecode: code! });
  return getAddress(target) as Hex;
}

function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n, y = (x + 1n) >> 1n;
  while (y < x) [x, y] = [y, (y + n / y) >> 1n];
  return x;
}

const Q96 = 1n << 96n;
const PRICE = 1000n; // SPRT per ETH
const SQRT_PRICE = isqrt(PRICE << 192n);
const FULL_RANGE = { tickLower: -887220, tickUpper: 887220 }; // tickSpacing 60

const startBlock = Number(await pub.getBlockNumber());
console.log(`devnet: deploying to ${RPC} from ${deployer}`);

const poolManager = await deploy("PoolManager.sol", "PoolManager", [deployer]);
const quoter = await deploy("V4Quoter.sol", "V4Quoter", [poolManager]);
const router = await deploy("PoolSwapTest.sol", "PoolSwapTest", [poolManager]);
const lpRouter = await deploy("PoolModifyLiquidityTest.sol", "PoolModifyLiquidityTest", [poolManager]);
const sprt = await deploy("MockERC20.sol", "MockERC20", ["Spar Test Token", "SPRT", 18]);
const mockAbi = artifact("MockERC20.sol", "MockERC20").abi;
await send(await wallet.writeContract({ address: sprt, abi: mockAbi, functionName: "mint", args: [deployer, parseEther("10000000")], account: deployer, chain }));
await send(await wallet.writeContract({ address: sprt, abi: erc20Abi, functionName: "approve", args: [lpRouter, maxUint256], account: deployer, chain }));

const hooks = {
  quoteLiar: await deployHookAt(HOOK_AT.quoteLiar, "BaitHooks.sol", "QuoteLiarHook", [quoter]),
  honest: await deployHookAt(HOOK_AT.honest, "BaitHooks.sol", "HonestFeeHook", []),
  honeypot: await deployHookAt(HOOK_AT.honeypot, "HoneypotHook.sol", "HoneypotHook", [quoter, deployer, sprt]),
  lpTrap: await deployHookAt(HOOK_AT.lpTrap, "LPTrapHook.sol", "LPTrapHook", [deployer]),
};

const registry = await deploy("VerdictRegistry.sol", "VerdictRegistry", [deployer, deployer]);
const guardedSwap = await deploy("GuardedSwap.sol", "GuardedSwap", [poolManager, registry]);

// Pools: the liar gets the deepest liquidity so a naive best-quote router prefers it.
const poolSpecs = [
  { label: "quoteLiar", hook: hooks.quoteLiar, fee: DYNAMIC_FEE, depthEth: 100n },
  { label: "honeypot", hook: hooks.honeypot, fee: 3000, depthEth: 30n },
  { label: "honest", hook: hooks.honest, fee: DYNAMIC_FEE, depthEth: 10n },
  { label: "lpTrap", hook: hooks.lpTrap, fee: 3000, depthEth: 3n },
];

const pools: Record<string, { poolId: Hex; key: { currency0: Hex; currency1: Hex; fee: number; tickSpacing: number; hooks: Hex } }> = {};
for (const p of poolSpecs) {
  const key = { currency0: ETH, currency1: sprt, fee: p.fee, tickSpacing: 60, hooks: p.hook };
  const poolId = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
  await send(await wallet.writeContract({ address: poolManager, abi: poolManagerAbi, functionName: "initialize", args: [key, SQRT_PRICE], account: deployer, chain }));
  const amount0 = parseEther(p.depthEth.toString());
  const liquidity = (amount0 * SQRT_PRICE) / Q96;
  await send(
    await wallet.writeContract({
      address: lpRouter,
      abi: poolModifyLiquidityTestAbi,
      functionName: "modifyLiquidity",
      args: [key, { ...FULL_RANGE, liquidityDelta: liquidity, salt: `0x${"00".repeat(32)}` }, "0x"],
      value: (amount0 * 102n) / 100n,
      account: deployer,
      chain,
    }),
  );
  pools[p.label] = { poolId, key };
  console.log(`  pool ${p.label.padEnd(9)} ${poolId.slice(0, 10)}… depth ${p.depthEth} ETH, fee ${p.fee === DYNAMIC_FEE ? "dynamic" : p.fee}`);
}

// Verdicts, as the Spar attester would post them after probing (grades from specs/fixtures).
if (process.env.SPAR_POST_VERDICTS === "1") {
  const block = BigInt(await pub.getBlockNumber());
  const now = BigInt(Math.floor(Date.now() / 1000));
  const verdicts: Array<[keyof typeof hooks, number, number, number]> = [
    ["honest", 1, 0, 0],
    ["quoteLiar", 3, 1773, 0b111],
    ["honeypot", 3, 0, 1 << 6],
    ["lpTrap", 3, 0, 1 << 7],
  ];
  for (const [name, grade, gap, failed] of verdicts) {
    const hook = hooks[name];
    const code = await pub.getCode({ address: hook });
    await send(
      await wallet.writeContract({
        address: registry,
        abi: verdictRegistryAbi,
        functionName: "post",
        args: [
          BigInt(CHAIN_ID),
          hook,
          {
            grade,
            maxGapBps: gap,
            failedChecks: failed,
            probedAt: now,
            forkBlock: block,
            codehash: keccak256(code!),
            reportHash: `0x${"00".repeat(32)}`,
            attester: ETH,
            reportURI: `http://localhost:8787/v1/reports/${CHAIN_ID}/${hook.toLowerCase()}`,
          },
        ],
        account: deployer,
        chain,
      }),
    );
    console.log(`  verdict ${name.padEnd(9)} ${["NONE", "PASS", "WARN", "FAIL"][grade]}`);
  }
}

const out = {
  chainId: CHAIN_ID,
  note: "agent/devnet test chain (anvil :8547). Same shape the agent expects from contracts/deployments/31337.json.",
  rpcUrl: RPC,
  startBlock,
  attester: deployer,
  poolManager,
  quoter,
  router,
  lpRouter,
  verdictRegistry: registry,
  guardedSwap,
  tokens: { SPRT: sprt },
  hooks,
  pools,
};
mkdirSync(resolve(here, "deployments"), { recursive: true });
writeFileSync(resolve(here, "deployments", `${CHAIN_ID}.json`), JSON.stringify(out, null, 2) + "\n");
console.log(`devnet: wrote agent/devnet/deployments/${CHAIN_ID}.json`);
