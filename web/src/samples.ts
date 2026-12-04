// Sample hooks for the check box.
// Live mode: the bait and control hooks from the local demo deployment (contracts/deployments/31337.json,
// written by the contracts stream's deploy script), when it exists. Demo mode: the fixtures.

import type { Mode } from "./api";
import { DEMO_HOOKS } from "./demo";
import { isAddress } from "./format";

export interface SampleHook {
  key: string;
  label: string;
  blurb?: string;
  chainId: number;
  hook: string;
}

interface DeployedHook {
  name: string;
  kind?: string;
  signal?: string;
  address: string;
}

interface DeploymentFile {
  chainId?: number;
  // DeployDemo.s.sol writes an array of hook entries; an older draft used a name -> address record.
  hooks?: DeployedHook[] | Record<string, unknown>;
}

/** Contract names in contracts/deployments/31337.json -> sample keys. */
const NAME_TO_KEY: Record<string, string> = {
  QuoteLiarHook: "quoteLiar",
  HonestFeeHook: "honest",
  HoneypotHook: "honeypot",
  LPTrapHook: "lpTrap",
};

// Optional at build time: an empty glob when the file doesn't exist yet.
const files = import.meta.glob<DeploymentFile>("../../contracts/deployments/31337.json", {
  eager: true,
  import: "default",
});
const deployment: DeploymentFile | undefined = Object.values(files)[0];

const KNOWN: Record<string, { label: string; blurb: string; order: number }> = {
  quoteLiar: { label: "Quote liar", blurb: "Quotes 0.30%, charges 18%", order: 0 },
  honest: { label: "Honest control", blurb: "Same fee for quotes and trades", order: 1 },
  honeypot: { label: "Honeypot", blurb: "Buying works, selling reverts", order: 2 },
  lpTrap: { label: "LP trap", blurb: "Swaps work, withdrawals don't", order: 3 },
};

function words(key: string): string {
  const s = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function deployedSamples(): SampleHook[] {
  const hooks = deployment?.hooks;
  if (!hooks) return [];
  const chainId = deployment?.chainId ?? 31337;
  const entries: { key: string; address: string; signal?: string }[] = Array.isArray(hooks)
    ? hooks.map((h) => ({ key: NAME_TO_KEY[h.name] ?? h.name.replace(/Hook$/, ""), address: h.address, signal: h.signal }))
    : Object.entries(hooks).map(([k, v]) => ({ key: k, address: String(v) }));
  return entries
    .filter((e) => isAddress(e.address))
    .map((e) => ({
      key: e.key,
      label: KNOWN[e.key]?.label ?? words(e.key),
      blurb: KNOWN[e.key]?.blurb ?? e.signal,
      chainId,
      hook: e.address.toLowerCase(),
      order: KNOWN[e.key]?.order ?? 10,
    }))
    .sort((a, b) => a.order - b.order)
    .map(({ order: _order, ...s }) => s);
}

export function sampleHooks(mode: Mode | undefined): SampleHook[] {
  if (mode === "live") {
    const d = deployedSamples();
    if (d.length) return d;
  }
  return DEMO_HOOKS.map((d) => ({ key: d.key, label: d.label, blurb: d.blurb, chainId: d.chainId, hook: d.hook }));
}

/** The quote liar to link to from the landing page. */
export function liarSample(mode: Mode | undefined): SampleHook {
  return sampleHooks(mode).find((s) => s.key === "quoteLiar" || s.key === "liar") ?? sampleHooks("demo")[0];
}
