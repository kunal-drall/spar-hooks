// Static checks: upgradeability markers, DELEGATECALL, minimal proxies, verified source (Sourcify, Blockscout, Etherscan v2).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress, type Hex } from "viem";
import type { ChainConfig } from "./config.ts";
import { DATA_DIR } from "./config.ts";
import type { HarnessOutput } from "./harness.ts";
import type { StaticFacts } from "./grade.ts";

const ZERO32 = `0x${"0".repeat(64)}`;

function slotAddress(v: Hex | undefined): Hex | undefined {
  if (!v || v.toLowerCase() === ZERO32) return undefined;
  return getAddress(`0x${v.slice(-40)}`);
}

/** Walk opcodes (skipping PUSH data and the trailing CBOR metadata) looking for DELEGATECALL (0xf4). */
export function hasDelegatecall(code: Hex): boolean {
  const b = Buffer.from(code.slice(2), "hex");
  let end = b.length;
  if (end > 2) {
    const metaLen = b.readUInt16BE(end - 2);
    if (metaLen + 2 <= end && metaLen < 200) end -= metaLen + 2;
  }
  for (let i = 0; i < end; i++) {
    const op = b[i];
    if (op === 0xf4) return true;
    if (op >= 0x60 && op <= 0x7f) i += op - 0x5f;
  }
  return false;
}

const ENV_OPS: Record<number, string> = {
  0x32: "tx.origin",
  0x3a: "tx.gasprice",
  0x41: "block.coinbase",
  0x44: "block.prevrandao",
  0x46: "block.chainid",
  0x48: "block.basefee",
  0x4a: "block.blobbasefee",
  0x5c: "tload",
};

/** Environment opcodes in the bytecode (PUSH data and CBOR metadata skipped). Honest MEV-tax hooks read gas price too. */
export function envOpcodes(code: Hex): string[] {
  const b = Buffer.from(code.slice(2), "hex");
  let end = b.length;
  if (end > 2) {
    const metaLen = b.readUInt16BE(end - 2);
    if (metaLen + 2 <= end && metaLen < 200) end -= metaLen + 2;
  }
  const found = new Set<string>();
  for (let i = 0; i < end; i++) {
    const op = b[i];
    if (ENV_OPS[op]) found.add(ENV_OPS[op]);
    if (op >= 0x60 && op <= 0x7f) i += op - 0x5f;
  }
  return [...found];
}

export function minimalProxyTarget(code: Hex): Hex | undefined {
  const c = code.toLowerCase();
  const m = c.match(/^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/);
  return m ? getAddress(`0x${m[1]}`) : undefined;
}

export function codeFacts(h: HarnessOutput): Omit<StaticFacts, "verified" | "verifiedBy"> & { envOpcodes: string[] } {
  const impl = slotAddress(h.proxy?.implementation);
  const beacon = slotAddress(h.proxy?.beacon);
  const admin = slotAddress(h.proxy?.admin);
  const uups = h.proxy?.proxiable && h.proxy.proxiable.toLowerCase() !== ZERO32;
  const kind = beacon ? "beacon" : impl ? "eip1967" : uups ? "uups" : admin ? "admin" : null;
  return {
    proxy: { kind, implementation: impl, beacon },
    minimalProxyTarget: h.code ? minimalProxyTarget(h.code) : undefined,
    delegatecall: h.code ? hasDelegatecall(h.code) : false,
    envOpcodes: h.code ? envOpcodes(h.code) : [],
  };
}

const CACHE = join(DATA_DIR, "verify-cache.json");
const DAY = 24 * 3600 * 1000;

function readCache(): Record<string, { verified: boolean; by: string; at: number }> {
  try {
    return existsSync(CACHE) ? JSON.parse(readFileSync(CACHE, "utf8")) : {};
  } catch {
    return {};
  }
}

async function getJson(url: string, ms = 6000): Promise<{ status: number; body: any }> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { accept: "application/json", "user-agent": "spar-probe/0.1" } });
    let body: any = null;
    try {
      body = await r.json();
    } catch {
      body = null;
    }
    return { status: r.status, body };
  } finally {
    clearTimeout(t);
  }
}

/** Verified source lookup. Returns verified=null when nothing could be reached or the chain is local. */
export async function checkVerified(chain: ChainConfig, address: Hex): Promise<{ verified: boolean | null; by?: string }> {
  if (chain.local) return { verified: null, by: "Local chain: no public verifier (bait sources live in contracts/src/bait)" };
  const key = `${chain.chainId}:${address.toLowerCase()}`;
  const cache = readCache();
  const hit = cache[key];
  if (hit && Date.now() - hit.at < DAY) return { verified: hit.verified, by: hit.by };

  let reached = false;
  let result: { verified: boolean; by: string } | null = null;
  try {
    const r = await getJson(`https://sourcify.dev/server/v2/contract/${chain.chainId}/${address}`);
    if (r.status === 200 && r.body?.match) result = { verified: true, by: `Sourcify ${String(r.body.match).replace("_", " ")}` };
    if (r.status === 200 || r.status === 404) reached = true;
  } catch {
    // unreachable
  }
  if (!result && chain.blockscout) {
    try {
      const r = await getJson(`${chain.blockscout}/api/v2/addresses/${address}`);
      if (r.status === 200) {
        reached = true;
        if (r.body?.is_verified === true) result = { verified: true, by: "Blockscout" };
      }
    } catch {
      // unreachable
    }
  }
  if (!result && process.env.ETHERSCAN_API_KEY) {
    try {
      const r = await getJson(
        `https://api.etherscan.io/v2/api?chainid=${chain.chainId}&module=contract&action=getsourcecode&address=${address}&apikey=${process.env.ETHERSCAN_API_KEY}`,
      );
      if (r.status === 200 && Array.isArray(r.body?.result)) {
        reached = true;
        if (r.body.result[0]?.SourceCode) result = { verified: true, by: "Etherscan" };
      }
    } catch {
      // unreachable
    }
  }
  if (!result && reached) result = { verified: false, by: "Checked Sourcify and Blockscout" };
  if (!result) return { verified: null, by: "Verifiers unreachable" };
  cache[key] = { ...result, at: Date.now() };
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(CACHE, JSON.stringify(cache, null, 1));
  } catch {
    // cache is best effort
  }
  return result;
}
