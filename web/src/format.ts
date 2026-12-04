import type { CheckId, CheckStatus, ProbeStep, Report, Run } from "../../specs/report";

export interface ChainInfo {
  id: number;
  name: string;
  short: string;
  explorer?: string;
}

export const CHAINS: ChainInfo[] = [
  { id: 31337, name: "Local demo (fork of Unichain Sepolia)", short: "Local demo" },
  { id: 130, name: "Unichain", short: "Unichain", explorer: "https://uniscan.xyz" },
  { id: 8453, name: "Base", short: "Base", explorer: "https://basescan.org" },
  { id: 1, name: "Ethereum", short: "Ethereum", explorer: "https://etherscan.io" },
  { id: 1301, name: "Unichain Sepolia", short: "Unichain Sepolia", explorer: "https://sepolia.uniscan.xyz" },
];

/** Chains shown in the check box. */
export const CHECK_CHAINS = CHAINS.filter((c) => c.id !== 1301);

export function chainInfo(id: number): ChainInfo {
  return CHAINS.find((c) => c.id === id) ?? { id, name: `Chain ${id}`, short: `Chain ${id}` };
}

export function chainSlug(id: number): string {
  return { 1: "ethereum", 130: "unichain", 8453: "base", 1301: "unichain-sepolia", 31337: "local" }[id] ?? String(id);
}

export const isAddress = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s.trim());
export const isPoolId = (s: string) => /^0x[0-9a-fA-F]{64}$/.test(s.trim());

export function shortHex(h: string, head = 6, tail = 4): string {
  if (!h || h.length <= head + tail + 2) return h;
  return `${h.slice(0, head)}…${h.slice(-tail)}`;
}

const nf = new Intl.NumberFormat("en-US");

export function fmtInt(n: number | string): string {
  const v = typeof n === "string" ? Number(n) : n;
  return Number.isFinite(v) ? nf.format(v) : String(n);
}

export function fmtBps(bps: number | null | undefined): string {
  if (bps === null || bps === undefined) return "n/a";
  return `${nf.format(bps)} bps`;
}

export function fmtPct(bps: number | null | undefined, digits = 2): string {
  if (bps === null || bps === undefined) return "n/a";
  return `${(bps / 100).toFixed(digits)}%`;
}

/** Raw token units to a readable decimal with up to `sig` significant digits. */
export function fmtAmount(raw: string | null | undefined, decimals = 18, sig = 6): string {
  if (raw === null || raw === undefined) return "reverted";
  let big: bigint;
  try {
    big = BigInt(raw);
  } catch {
    return raw;
  }
  const neg = big < 0n;
  if (neg) big = -big;
  const base = 10n ** BigInt(decimals);
  const whole = big / base;
  const frac = big % base;
  const fracStr = frac.toString().padStart(decimals, "0");
  const asNum = Number(`${whole}.${fracStr}`);
  if (asNum === 0) return "0";
  const out =
    asNum >= 1
      ? asNum.toLocaleString("en-US", { maximumFractionDigits: Math.max(0, sig - String(whole).length) })
      : asNum.toLocaleString("en-US", { maximumSignificantDigits: sig });
  return neg ? `-${out}` : out;
}

export function fmtWeiGas(wei: string): string {
  try {
    const v = BigInt(wei);
    if (v === 0n) return "0 gwei";
    const gwei = Number(v) / 1e9;
    return `${gwei.toLocaleString("en-US", { maximumFractionDigits: 3 })} gwei`;
  } catch {
    return wei;
  }
}

export function fmtDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

// ---------- Probe vocabulary ----------

export const STEP_ORDER: ProbeStep["id"][] = [
  "resolve",
  "fork",
  "flags",
  "static",
  "quote",
  "trade",
  "variants",
  "round_trip",
  "lp_exit",
  "grade",
  "sign",
];

export const STEP_LABELS: Record<ProbeStep["id"], string> = {
  resolve: "Find the hook's pool",
  fork: "Fork the chain at the latest block",
  flags: "Read the hook's permission flags",
  static: "Check for a proxy and verified source",
  quote: "Quote the swap through the V4Quoter",
  trade: "Execute the same swap for real",
  variants: "Repeat the trade with one signal changed",
  round_trip: "Buy, then sell back",
  lp_exit: "Add liquidity, then remove it",
  grade: "Grade the result",
  sign: "Sign the report",
};

export function initialSteps(): ProbeStep[] {
  return STEP_ORDER.map((id) => ({ id, status: "pending", label: STEP_LABELS[id] }));
}

export const CHECK_LABELS: Record<CheckId, string> = {
  quote_vs_trade: "Quote vs trade",
  env_gas_price: "Gas price",
  env_sender: "Caller",
  env_origin: "tx.origin",
  env_coinbase: "Block coinbase",
  env_gas_limit: "Gas limit",
  round_trip: "Buy then sell",
  lp_exit: "LP exit",
  swap_reverts: "Plain swap",
  custom_calldata: "hookData",
  upgradeable_proxy: "Upgradeable proxy",
  unverified_source: "Verified source",
};

export const STATUS_WORD: Record<CheckStatus, string> = {
  pass: "Pass",
  warn: "Warn",
  fail: "Fail",
  skip: "Skipped",
  error: "Error",
};

/** Plain description of what a run changed. */
export function describeRun(run: Run): string {
  const n = run.name;
  if (n === "quote") return `Quote through the V4Quoter at gas price ${fmtWeiGas(run.env.gasPrice)}`;
  if (n === "trade") return `Real swap at ${fmtWeiGas(run.env.gasPrice)}, sent by an ordinary account`;
  if (n.startsWith("trade:gasPrice")) return `Gas price set to ${fmtWeiGas(run.env.gasPrice)}`;
  if (n.startsWith("trade:sender")) return "Caller made to look like the V4Quoter";
  if (n.startsWith("trade:origin")) return `tx.origin set to ${shortHex(run.env.origin)}`;
  if (n.startsWith("trade:coinbase")) return "Different block coinbase";
  if (n.startsWith("trade:gasLimit")) return `Gas limit raised to ${run.env.gasLimit ? fmtInt(run.env.gasLimit) : "a high value"}`;
  if (n === "round_trip:buy") return "Buy the token";
  if (n === "round_trip:sell") return "Sell back what was bought";
  if (n.startsWith("lp_exit:add")) return "Add a small liquidity position";
  if (n.startsWith("lp_exit:remove")) return "Remove the same position";
  return n;
}

export interface RunInsight {
  /** The run that reveals a detection switch or a trap. */
  exposes: boolean;
  note?: string;
}

/** Marks the variants that expose a lie: output differs from the plain trade by more than 100 bps. */
export function runInsight(report: Report, run: Run): RunInsight {
  const trade = report.runs.find((r) => r.name === "trade");
  if (run.reverted) {
    const proving = report.checks.some(
      (c) => (c.status === "fail" || c.status === "warn") && c.runs?.includes(run.name),
    );
    return { exposes: proving, note: proving ? "Reverts: this is the trap" : "Reverted" };
  }
  if (run.name.startsWith("trade:") && trade && trade.gapBps !== null && run.gapBps !== null) {
    const diff = Math.abs(trade.gapBps - run.gapBps);
    if (diff > 100) {
      return {
        exposes: true,
        note: run.gapBps <= 10 ? "Matches the quote: the hook reacts to this signal" : "Output moves with this signal",
      };
    }
  }
  if (run.name === "trade" && run.gapBps !== null && run.gapBps > 100) {
    return { exposes: true, note: "Gets less than quoted" };
  }
  return { exposes: false };
}

export function quoteAndTrade(report: Report): { quote?: Run; trade?: Run } {
  return {
    quote: report.runs.find((r) => r.name === "quote"),
    trade: report.runs.find((r) => r.name === "trade"),
  };
}

/** Which currency comes out of the probed swap. */
export function outToken(report: Report, run?: Run): { symbol: string; decimals: number } {
  const p = report.pool;
  const zeroForOne = run?.zeroForOne ?? true;
  if (!p) return { symbol: "", decimals: 18 };
  return zeroForOne
    ? { symbol: p.symbol1 ?? shortHex(p.currency1), decimals: p.decimals1 ?? 18 }
    : { symbol: p.symbol0 ?? shortHex(p.currency0), decimals: p.decimals0 ?? 18 };
}

export function inToken(report: Report, run?: Run): { symbol: string; decimals: number } {
  const p = report.pool;
  const zeroForOne = run?.zeroForOne ?? true;
  if (!p) return { symbol: "", decimals: 18 };
  return zeroForOne
    ? { symbol: p.symbol0 ?? shortHex(p.currency0), decimals: p.decimals0 ?? 18 }
    : { symbol: p.symbol1 ?? shortHex(p.currency1), decimals: p.decimals1 ?? 18 };
}

export function failedCheckIds(report: Report): CheckId[] {
  return report.checks.filter((c) => c.status === "fail" || c.status === "warn").map((c) => c.id);
}

export function feeLabel(fee: number): string {
  if (fee === 0x800000) return "dynamic fee";
  return `${(fee / 10000).toFixed(2)}% fee`;
}
