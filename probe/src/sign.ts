// Canonical JSON, reportHash, EIP-712 verdict signing and relaying to VerdictRegistry.postSigned.
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  getAddress,
  hashTypedData,
  http,
  keccak256,
  parseAbi,
  toBytes,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Grade, Report } from "../../specs/report.ts";
import { getChain, localDeployment, publicUrl } from "./config.ts";

/** Anvil account #1. Only a default for the local demo; override with SPAR_ATTESTER_KEY in probe/.env. */
const ANVIL_1 = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canonicalJson(x))).join(",")}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

/**
 * keccak256 of the report's canonical JSON with `signature` removed. `onchain` is also removed: it holds the
 * relay transaction hash, which only exists after the hash has been signed.
 */
export function reportHash(r: Report): Hex {
  const { signature: _s, onchain: _o, ...rest } = r;
  return keccak256(toBytes(canonicalJson(rest)));
}

export const GRADE_ENUM: Record<Grade, number> = { PASS: 1, WARN: 2, FAIL: 3 };

export const VERDICT_TYPES = {
  Verdict: [
    { name: "chainId", type: "uint256" },
    { name: "hook", type: "address" },
    { name: "grade", type: "uint8" },
    { name: "maxGapBps", type: "uint16" },
    { name: "failedChecks", type: "uint32" },
    { name: "probedAt", type: "uint64" },
    { name: "forkBlock", type: "uint64" },
    { name: "codehash", type: "bytes32" },
    { name: "reportHash", type: "bytes32" },
    { name: "reportURI", type: "string" },
  ],
} as const;

export const REGISTRY_ABI = parseAbi([
  "struct Verdict { uint8 grade; uint16 maxGapBps; uint32 failedChecks; uint64 probedAt; uint64 forkBlock; bytes32 codehash; bytes32 reportHash; address attester; string reportURI; }",
  "function postSigned(uint256 chainId, address hook, Verdict v, bytes signature)",
  "function verdictOf(uint256 chainId, address hook) view returns (Verdict)",
  "function isCleared(address hook, bool allowWarn) view returns (bool)",
  "function isAttester(address account) view returns (bool)",
  "function domainSeparator() view returns (bytes32)",
  "function verdictDigest(uint256 chainId, address hook, Verdict v) view returns (bytes32)",
]);

export interface RegistryRef {
  address: Hex;
  chainId: number;
  rpc: string;
}

/** The local VerdictRegistry from contracts/deployments/31337.json, if deployed. */
export function localRegistry(): RegistryRef | null {
  const d = localDeployment();
  const addr = d?.verdictRegistry ?? d?.VerdictRegistry ?? d?.registry ?? d?.contracts?.VerdictRegistry ?? d?.contracts?.verdictRegistry;
  if (!addr) return null;
  return { address: getAddress(addr), chainId: Number(d?.chainId ?? 31337), rpc: getChain(31337).forkRpc };
}

export function attester() {
  const key = (process.env.SPAR_ATTESTER_KEY ?? ANVIL_1) as Hex;
  return privateKeyToAccount(key);
}

export function reportURI(r: Pick<Report, "chainId" | "hook">): string {
  return `${publicUrl()}/v1/reports/${r.chainId}/${r.hook.toLowerCase()}`;
}

export function verdictMessage(r: Report, hash: Hex) {
  return {
    chainId: BigInt(r.chainId),
    hook: getAddress(r.hook),
    grade: GRADE_ENUM[r.grade],
    maxGapBps: Math.min(65535, Math.max(0, Math.round(r.maxGapBps))),
    failedChecks: r.failedChecks >>> 0,
    probedAt: BigInt(Math.floor(Date.parse(r.probedAt) / 1000)),
    forkBlock: BigInt(r.forkBlock),
    codehash: r.codehash,
    reportHash: hash,
    reportURI: reportURI(r),
  };
}

/** Adds `onchain` (registry ref) and `signature` to the report. */
export async function signReport(r: Report, reg: RegistryRef): Promise<Report> {
  const acct = attester();
  r.onchain = { registry: reg.address, registryChainId: reg.chainId };
  const hash = reportHash(r);
  const signature = await acct.signTypedData({
    domain: { name: "Spar", version: "1", chainId: reg.chainId, verifyingContract: reg.address },
    types: VERDICT_TYPES,
    primaryType: "Verdict",
    message: verdictMessage(r, hash),
  });
  r.signature = { attester: acct.address, signature, reportHash: hash };
  return r;
}

function client(reg: RegistryRef) {
  const chain = defineChain({
    id: reg.chainId,
    name: "spar-local",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [reg.rpc] } },
  });
  return { chain, pub: createPublicClient({ chain, transport: http(reg.rpc) }) };
}

/** Relay a signed verdict to the local registry. Only ever targets the local demo chain. */
export async function postSigned(r: Report, reg: RegistryRef): Promise<Hex> {
  if (!r.signature) throw new Error("report is not signed");
  if (reg.chainId !== 31337 && reg.chainId !== 1301) throw new Error("refusing to post to a non-demo chain");
  const { chain, pub } = client(reg);
  const acct = attester();
  const wallet = createWalletClient({ account: acct, chain, transport: http(reg.rpc) });
  const m = verdictMessage(r, r.signature.reportHash);
  const v = {
    grade: m.grade,
    maxGapBps: m.maxGapBps,
    failedChecks: m.failedChecks,
    probedAt: m.probedAt,
    forkBlock: m.forkBlock,
    codehash: m.codehash,
    reportHash: m.reportHash,
    attester: acct.address,
    reportURI: m.reportURI,
  };
  // Our EIP-712 encoding must match the registry's before we spend a transaction on it.
  const ours = hashTypedData({
    domain: { name: "Spar", version: "1", chainId: reg.chainId, verifyingContract: reg.address },
    types: VERDICT_TYPES,
    primaryType: "Verdict",
    message: m,
  });
  try {
    const theirs = await pub.readContract({ address: reg.address, abi: REGISTRY_ABI, functionName: "verdictDigest", args: [m.chainId, m.hook, v] });
    if (theirs.toLowerCase() !== ours.toLowerCase()) throw new Error(`EIP-712 digest mismatch: engine ${ours}, registry ${theirs}`);
  } catch (e: any) {
    if (String(e?.message ?? "").includes("mismatch")) throw e;
  }
  const hash = await wallet.writeContract({
    address: reg.address,
    abi: REGISTRY_ABI,
    functionName: "postSigned",
    args: [m.chainId, m.hook, v, r.signature.signature],
  });
  const rcpt = await pub.waitForTransactionReceipt({ hash, timeout: 30_000 });
  if (rcpt.status !== "success") throw new Error(`postSigned reverted (tx ${hash})`);
  r.onchain = { registry: reg.address, registryChainId: reg.chainId, txHash: hash };
  return hash;
}

export async function readVerdict(reg: RegistryRef, chainId: number, hook: Hex) {
  const { pub } = client(reg);
  const v = await pub.readContract({ address: reg.address, abi: REGISTRY_ABI, functionName: "verdictOf", args: [BigInt(chainId), getAddress(hook)] });
  return v;
}

export function registryClient(reg: RegistryRef) {
  return client(reg).pub;
}
