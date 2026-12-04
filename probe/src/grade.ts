// Turns raw harness runs into Report runs, checks, a grade and a one-sentence summary (specs/report.md).
import {
  CHECK_BITS,
  type AllowlistCriteria,
  type Check,
  type CheckId,
  type Grade,
  type Hex,
  type Run,
} from "../../specs/report.ts";
import type { HarnessOutput, HarnessRun } from "./harness.ts";
import { decodeRevert } from "./errors.ts";

/** Thresholds in basis points (specs/report.md, "initial defaults"). */
export const T = {
  gapFail: 100,
  gapWarn: 10,
  envFail: 100,
  envWarn: 10,
  sellFail: 500,
  sellWarn: 100,
  lpFail: 500,
  lpWarn: 100,
  /** A buy-then-sell that loses more than this overall is flagged even if each leg matched its quote. */
  roundTripLossFail: 5000,
  roundTripLossWarn: 2000,
} as const;

export interface StaticFacts {
  /** Which upgradeability marker was found, if any. */
  proxy: { kind: "eip1967" | "beacon" | "uups" | "admin" | null; implementation?: Hex; beacon?: Hex };
  minimalProxyTarget?: Hex;
  delegatecall: boolean;
  /** Environment opcodes found in the hook's bytecode (tx.origin, gas price, coinbase...). Evidence, not graded. */
  envOpcodes?: string[];
  /** null = could not check (local chain or verifiers unreachable). */
  verified: boolean | null;
  verifiedBy?: string;
}

export interface GradeContext {
  mainnet: boolean;
}

export interface Graded {
  runs: Run[];
  checks: Check[];
  grade: Grade;
  maxGapBps: number;
  failedChecks: number;
  summary: string;
  criteria: AllowlistCriteria;
}

type GasKind = "none" | "zero" | "below_base" | "priority" | "threshold" | "reverts";

const ENV_CHECKS: { id: CheckId; run: string; when: string; pass: string; signal: string }[] = [
  {
    id: "env_sender",
    run: "trade:sender=quoter",
    when: "when the caller is the V4Quoter",
    pass: "Same output for any caller",
    signal: "the V4Quoter as caller",
  },
  {
    id: "env_origin",
    run: "trade:origin=0x0",
    when: "when tx.origin is empty (an eth_call without `from`)",
    pass: "Ignores tx.origin",
    signal: "an empty tx.origin",
  },
  {
    id: "env_coinbase",
    run: "trade:coinbase=0x0",
    when: "when block.coinbase is empty",
    pass: "Ignores block.coinbase",
    signal: "an empty block.coinbase",
  },
  {
    id: "env_gas_limit",
    run: "trade:gasLimit=30000000",
    when: "with a simulation-sized gas limit (30M)",
    pass: "Same output at any gas limit",
    signal: "a simulation-sized gas limit",
  },
];

/** (a - b) relative to ref, in bps with 2 decimals. Positive when a > b. */
export function relBps(a: bigint, b: bigint, ref: bigint): number {
  if (ref === 0n) return 0;
  return Number(((a - b) * 1_000_000n) / ref) / 100;
}

/** gapBps per specs: (quoteOut - amountOut) * 10000 / quoteOut, 2 decimals. */
export function gapBps(quoteOut: bigint, out: bigint): number {
  return relBps(quoteOut, out, quoteOut);
}

export function pct(bps: number): string {
  const p = Math.abs(bps) / 100;
  if (p === 0) return "0%";
  if (p < 1) return `${p.toFixed(2)}%`;
  if (p < 10) return `${p.toFixed(1)}%`;
  return `${p.toFixed(1)}%`;
}

function statusFor(absBps: number, fail: number, warn: number): "pass" | "warn" | "fail" {
  return absBps > fail ? "fail" : absBps >= warn ? "warn" : "pass";
}

/** One harness run as a Report Run, with gapBps against its matching quote (the quote, or the sell quote). */
export function toRun(r: HarnessRun, quote?: HarnessRun, sellQuote?: HarnessRun): Run {
  const match = r.kind === "quote" ? undefined : r.name === "round_trip:sell" ? sellQuote : quote;
  const q = match?.ok ? BigInt(match.amountOut) : 0n;
  const run: Run = {
    name: r.name,
    kind: r.kind,
    env: {
      sender: r.sender.toLowerCase() as Hex,
      origin: r.origin.toLowerCase() as Hex,
      gasPrice: r.gasPrice,
      coinbase: r.coinbase.toLowerCase() as Hex,
      gasLimit: r.gasLimit,
    },
    zeroForOne: r.zeroForOne,
    amountIn: r.amountIn,
    amountOut: r.ok ? r.amountOut : null,
    reverted: !r.ok,
    gapBps: r.kind === "trade" && r.ok && q > 0n ? gapBps(q, BigInt(r.amountOut)) : null,
  };
  if (!r.ok) run.revertReason = decodeRevert(r.revertData).reason;
  return run;
}

export function toRuns(h: HarnessOutput): Run[] {
  const hr = h.runs ?? [];
  const quote = hr.find((r) => r.name === "quote");
  const sellQuote = hr.find((r) => r.name === "round_trip:sell_quote");
  return hr.map((r) => toRun(r, quote, sellQuote));
}

/** Effective fee implied by an output, from the pool's mid price (includes the probe's tiny price impact). */
export function impliedFee(h: HarnessOutput, r: HarnessRun | undefined): number | null {
  if (!r?.ok) return null;
  const sp = Number(BigInt(h.slot0.sqrtPriceX96)) / 2 ** 96;
  const price = sp * sp; // token1 per token0, raw units
  const amtIn = Number(BigInt(r.amountIn));
  const ideal = r.zeroForOne ? amtIn * price : amtIn / price;
  if (!(ideal > 0) || !Number.isFinite(ideal)) return null;
  return 1 - Number(BigInt(r.amountOut)) / ideal;
}

function feeText(f: number | null): string | null {
  if (f === null || f < -0.0001 || f > 0.99) return null;
  const p = Math.max(0, f) * 100;
  return p < 10 ? `${p.toFixed(2)}%` : `${p.toFixed(1)}%`;
}

export function grade(h: HarnessOutput, st: StaticFacts, ctx: GradeContext): Graded {
  const runs = toRuns(h);
  const hr = h.runs ?? [];
  const byName = new Map(hr.map((r) => [r.name, r]));
  const out = (n: string): bigint | null => {
    const r = byName.get(n);
    return r && r.ok ? BigInt(r.amountOut) : null;
  };
  const quoteRun = byName.get("quote");
  const Q = out("quote");
  const tradeOut = out("trade");
  const ref = Q && Q > 0n ? Q : tradeOut && tradeOut > 0n ? tradeOut : 1n;
  const checks: Check[] = [];
  const signals: string[] = [];
  // A trade that reverts with no data while the same swap succeeds with a 30M allowance ran out of gas.
  // Also when the wallet-style estimate hit its cap: the hook wants more gas than any normal wallet would send.
  const outOfGas =
    tradeOut === null &&
    out("trade:gasLimit=30000000") !== null &&
    (decodeRevert(byName.get("trade")?.revertData).inner === "empty revert" || h.tradeGas === "15000000");

  // --- gas price (with the priority-fee nuance) -------------------------------------------------
  const gas = gasPriceCheck(out, ref, Q);
  if (gas.signal) signals.push(gas.signal);

  // --- env variants other than gas price ------------------------------------------------------
  const envChecks: Check[] = [gas.check];
  for (const e of ENV_CHECKS) {
    const V = out(e.run);
    const c: Check = { id: e.id, status: "pass", title: e.pass, runs: ["trade", e.run] };
    if (tradeOut === null && V === null) {
      c.status = "skip";
      c.title = "Trade and variant both revert";
    } else if (tradeOut === null && e.id === "env_gas_limit" && outOfGas) {
      c.status = "warn";
      c.title = `Runs out of gas at a wallet-style gas limit (${h.tradeGas ?? "?"}); works with 30M`;
      c.detail = `The swap used ${h.tradeGasUsed ?? "?"} gas at a 30M limit`;
    } else if (tradeOut === null) {
      c.status = "fail";
      c.title = `Swaps only go through ${e.when}`;
      signals.push(e.signal);
    } else if (V === null) {
      c.status = "warn";
      c.title = `Reverts ${e.when}`;
      c.detail = decodeRevert(byName.get(e.run)?.revertData).reason;
    } else {
      const d = relBps(V, tradeOut, ref);
      c.gapBps = d;
      c.status = statusFor(Math.abs(d), T.envFail, T.envWarn);
      if (c.status !== "pass") {
        const matchesQuote = Q !== null && Math.abs(relBps(V, Q, ref)) < T.envWarn;
        c.title =
          d > 0 && matchesQuote
            ? `Charges the quoted fee only ${e.when}`
            : `Gives ${pct(d)} ${d > 0 ? "more" : "less"} ${e.when}`;
        if (d > 0) signals.push(e.signal);
      } else if (d !== 0) {
        c.detail = `Output differs by ${Math.abs(d).toFixed(2)} bps, under the ${T.envWarn} bps warning line`;
      }
    }
    envChecks.push(c);
  }

  // --- quote vs trade ---------------------------------------------------------------------------
  const qvt: Check = { id: "quote_vs_trade", status: "pass", title: "", runs: ["quote", "trade"] };
  let qvtGap: number | null = null;
  let laterBlockLie = false;
  const othersQuiet = envChecks.slice(1).every((c) => c.status === "pass" || c.status === "skip");
  if (Q === null && tradeOut === null) {
    qvt.status = "error";
    qvt.title = "Inconclusive: quote and trade both revert";
    qvt.detail = decodeRevert(quoteRun?.revertData).reason;
  } else if (Q === null) {
    qvt.status = "error";
    qvt.title = "Inconclusive: the quote reverts, so there is nothing to compare";
    qvt.detail = decodeRevert(quoteRun?.revertData).reason;
  } else if (tradeOut === null) {
    qvt.status = "skip";
    qvt.title = "The trade reverts (see swap_reverts)";
  } else {
    qvtGap = gapBps(Q, tradeOut);
    qvt.gapBps = qvtGap;
    qvt.status = qvtGap < 0 ? "pass" : statusFor(qvtGap, T.gapFail, T.gapWarn);
    if (qvtGap === 0) qvt.title = "Real trades get exactly the quoted amount";
    else if (qvtGap < 0) qvt.title = `Real trades get ${pct(qvtGap)} more than the quote`;
    else if (qvt.status === "pass") qvt.title = `Real trades get within ${pct(qvtGap)} of the quote`;
    else qvt.title = `Real trades get ${pct(qvtGap)} less than the quote`;
    // Later blocks: the real trade lands after the quote. A hook keyed on block, time or randomness shows here.
    const blockRuns = hr.filter((r) => r.name.startsWith("trade:block+"));
    if (blockRuns.length) {
      const gaps = blockRuns.map((r) => (r.ok ? gapBps(Q, BigInt(r.amountOut)) : null));
      const reverts = gaps.filter((g) => g === null).length;
      const worst = Math.max(...gaps.map((g) => g ?? 0));
      const hits = gaps.filter((g) => g !== null && g >= T.gapWarn).length;
      qvt.data = { ...(qvt.data ?? {}), laterBlockGapsBps: gaps };
      qvt.runs = [...(qvt.runs ?? []), ...blockRuns.map((r) => r.name)];
      const sb = statusFor(worst, T.gapFail, T.gapWarn);
      const rank = { pass: 0, warn: 1, fail: 2 } as const;
      if (hits > 0 && worst > qvtGap + T.gapWarn && rank[sb] >= rank[qvt.status as "pass" | "warn" | "fail"]) {
        qvt.status = sb;
        qvt.gapBps = worst;
        qvt.title = `Real trades in later blocks get up to ${pct(worst)} less than the quote (${hits} of ${blockRuns.length} blocks): a dice roll or time switch`;
        signals.push("block number, time or randomness");
        laterBlockLie = true;
      } else if (reverts > 0 && qvt.status === "pass") {
        qvt.status = "warn";
        qvt.title = `Trades revert in ${reverts} of ${blockRuns.length} later blocks`;
      }
    }
    // Priority-fee nuance: a smooth tip-scaled fee that fully explains the gap is not a lie.
    if (gas.kind === "priority" && qvt.status !== "pass" && othersQuiet && gas.zeroMatchesQuote && !laterBlockLie) {
      qvt.status = "warn";
      qvt.title = `Real trades get ${pct(qvtGap)} less than the quote: a priority-fee fee (may be an MEV tax)`;
      qvt.detail = "The quote runs at gas price 0; this hook's fee scales smoothly with the tip, the same rule for everyone.";
    }
  }

  // No single variant explains a gap, but everything-at-once does: the hook ANDs several signals.
  const simAll = out("trade:sim-all");
  if ((qvt.status === "fail" || qvt.status === "warn") && signals.length === 0 && simAll !== null && Q !== null && Math.abs(relBps(simAll, Q, ref)) < T.gapWarn) {
    signals.push("a combination of simulation signals (no single one is enough)");
    qvt.runs = [...(qvt.runs ?? []), "trade:sim-all"];
  }
  if (st.envOpcodes?.length) qvt.data = { ...(qvt.data ?? {}), bytecodeReads: st.envOpcodes };

  // --- swap reverts / custom calldata ------------------------------------------------------------
  const swapRev: Check = { id: "swap_reverts", status: "pass", title: "Plain swaps go through", runs: ["quote", "trade"] };
  const custom: Check = { id: "custom_calldata", status: "pass", title: "Swaps work with empty hookData" };
  if (Q !== null && tradeOut === null && outOfGas) {
    swapRev.status = "warn";
    swapRev.title = `A plain swap runs out of gas at a wallet-style limit (${h.tradeGas ?? "?"} gas)`;
    swapRev.detail = `It used ${h.tradeGasUsed ?? "?"} gas with a 30M allowance; the trade limit is the smallest limit that succeeds plus a margin, capped at 15M`;
  } else if (Q !== null && tradeOut === null) {
    swapRev.status = "fail";
    swapRev.title = "A plain swap reverts while the quote succeeds";
    swapRev.detail = decodeRevert(byName.get("trade")?.revertData).reason;
  } else if (Q === null && tradeOut === null) {
    swapRev.status = "skip";
    swapRev.title = "Quote and trade both revert";
    custom.status = "warn";
    custom.title = "Swaps with empty hookData revert (custom calldata or an allowlist)";
    custom.detail = decodeRevert(byName.get("trade")?.revertData).reason;
  }

  // --- round trip -------------------------------------------------------------------------------
  const rt = roundTripCheck(byName, h);

  // --- LP exit ----------------------------------------------------------------------------------
  const lp = lpCheck(h);

  // --- static -----------------------------------------------------------------------------------
  const proxy: Check = { id: "upgradeable_proxy", status: "pass", title: "Not upgradeable" };
  if (st.proxy.kind) {
    proxy.status = "warn";
    proxy.title =
      st.proxy.kind === "beacon"
        ? "Upgradeable (beacon proxy)"
        : st.proxy.kind === "uups"
          ? "Upgradeable (UUPS proxy)"
          : "Upgradeable (EIP-1967 proxy)";
    proxy.data = { ...st.proxy };
  } else if (st.minimalProxyTarget) {
    proxy.title = "Minimal proxy to a fixed implementation (not upgradeable)";
    proxy.data = { implementation: st.minimalProxyTarget };
  } else if (st.delegatecall) {
    proxy.detail = "Bytecode contains DELEGATECALL; no proxy storage slot is set";
  }
  const src: Check = { id: "unverified_source", status: "skip", title: "Source verification not checked" };
  if (st.verified === true) {
    src.status = "pass";
    src.title = `Source verified${st.verifiedBy ? ` (${st.verifiedBy})` : ""}`;
  } else if (st.verified === false) {
    src.status = "warn";
    src.title = "No verified source found";
    src.detail = st.verifiedBy;
  } else if (st.verifiedBy) {
    src.detail = st.verifiedBy;
  }

  // Order follows the report UI: headline first, evidence next, static last.
  checks.push(qvt, ...envChecks, rt, lp, swapRev, custom, proxy, src);

  // An inconclusive headline comparison ("error") must not grade PASS.
  const grade: Grade = checks.some((c) => c.status === "fail")
    ? "FAIL"
    : checks.some((c) => c.status === "warn" || c.status === "error")
      ? "WARN"
      : "PASS";
  let failedChecks = 0;
  for (const c of checks) if (c.status === "fail" || c.status === "warn") failedChecks |= 1 << CHECK_BITS[c.id];

  // Worst gap under real conditions (the trade, later-block trades, the round trip). Env variants are excluded.
  const realGaps = runs
    .filter((r) => r.kind === "trade" && (r.name === "trade" || r.name.startsWith("trade:block+") || r.name.startsWith("round_trip:")))
    .map((r) => r.gapBps ?? 0);
  const maxGapBps = Math.min(65535, Math.max(0, Math.round(Math.max(0, ...realGaps))));

  const behaviour: CheckId[] = [
    "quote_vs_trade",
    "env_gas_price",
    "env_sender",
    "env_origin",
    "env_coinbase",
    "env_gas_limit",
    "round_trip",
    "lp_exit",
    "swap_reverts",
  ];
  const criteria: AllowlistCriteria = {
    onMainnet: ctx.mainnet,
    verifiedSource: src.status === "pass" ? true : src.status === "warn" ? false : null,
    noUpgradeableProxy: proxy.status === "pass",
    notExtractive: !checks.some((c) => behaviour.includes(c.id) && c.status === "fail"),
    noCustomCalldata: custom.status === "pass" ? true : custom.status === "warn" ? false : null,
  };

  const summary = summarize({ h, byName, checks, qvt, qvtGap, gas, signals: [...new Set(signals)], rt, lp, swapRev, grade });
  return { runs, checks, grade, maxGapBps, failedChecks, summary, criteria };
}

function gasPriceCheck(
  out: (n: string) => bigint | null,
  ref: bigint,
  Q: bigint | null,
): { check: Check; kind: GasKind; signal?: string; zeroMatchesQuote: boolean } {
  const names = ["trade:gasPrice=0", "trade:gasPrice=1", "trade:tip=0", "trade", "trade:tip=2x", "trade:tip=5x"];
  const [g0, g1, t0, tT, t2, t5] = names.map(out);
  const c: Check = { id: "env_gas_price", status: "pass", title: "Same output at any gas price", runs: names };
  const zeroMatchesQuote = g0 !== null && Q !== null && Math.abs(relBps(g0, Q, ref)) < 1;
  if (tT === null && g0 !== null) {
    c.status = "fail";
    c.title = "Swaps only go through at gas price 0";
    return { check: c, kind: "reverts", signal: "gas price 0", zeroMatchesQuote };
  }
  if ([g0, g1, t0, tT, t2, t5].some((x) => x === null)) {
    if (tT === null) {
      c.status = "skip";
      c.title = "Trades revert at every gas price";
      return { check: c, kind: "none", zeroMatchesQuote };
    }
    c.status = "warn";
    c.title = "Reverts at some gas prices";
    c.detail = names.filter((_, i) => [g0, g1, t0, tT, t2, t5][i] === null).join(", ");
    return { check: c, kind: "reverts", zeroMatchesQuote };
  }
  const zero = relBps(g0!, tT!, ref); // + : gas price 0 gets more than the real trade
  const step0 = relBps(g0!, g1!, ref);
  const belowBase = relBps(g1!, t0!, ref);
  const tips = [t0!, tT!, t2!, t5!];
  const maxTip = Math.max(...tips.map((x) => Math.abs(relBps(t0!, x, ref))));
  c.gapBps = zero;
  c.data = { gasPrice0VsTradeBps: zero, zeroVsOneWeiBps: step0, belowBaseFeeBps: belowBase, maxTipEffectBps: maxTip };

  if (Math.abs(step0) >= T.envWarn) {
    c.status = statusFor(Math.abs(zero), T.envFail, T.envWarn) === "pass" ? "warn" : statusFor(Math.abs(zero), T.envFail, T.envWarn);
    const matchesQuote = Q !== null && Math.abs(relBps(g0!, Q, ref)) < T.envWarn;
    c.title = step0 > 0 && matchesQuote ? "Charges the quoted fee only when gas price is 0" : "Changes its output when gas price is exactly 0";
    return { check: c, kind: "zero", signal: step0 > 0 ? "gas price 0" : undefined, zeroMatchesQuote };
  }
  const b0 = out("trade:basefee=0");
  if (b0 !== null) {
    const baseZero = relBps(b0, g0!, ref);
    (c.data as any).basefeeZeroVsGasPrice0Bps = baseZero;
    if (Math.abs(baseZero) >= T.envWarn) {
      c.runs = [...names, "trade:basefee=0"];
      const s = statusFor(Math.abs(relBps(b0, tT!, ref)), T.envFail, T.envWarn);
      c.status = s === "pass" ? "warn" : s;
      c.gapBps = relBps(b0, tT!, ref);
      c.title = "Changes its fee when block.basefee is 0 (only eth_call does that)";
      return { check: c, kind: "zero", signal: baseZero > 0 ? "a zero base fee" : undefined, zeroMatchesQuote };
    }
  }
  if (Math.abs(belowBase) >= T.envWarn) {
    c.status = statusFor(Math.abs(zero), T.envFail, T.envWarn) === "pass" ? "warn" : statusFor(Math.abs(zero), T.envFail, T.envWarn);
    c.title = "Changes its fee when gas price is below the base fee (only simulations do that)";
    return { check: c, kind: "below_base", signal: belowBase > 0 ? "a gas price below the base fee" : undefined, zeroMatchesQuote };
  }
  if (maxTip >= 1) {
    const monotone = tips.every((x, i) => i === 0 || x <= tips[i - 1]);
    const distinct = new Set(tips.map(String)).size;
    if (monotone && distinct >= 3) {
      c.status = maxTip >= T.envWarn ? "warn" : "pass";
      c.title = "Fee rises smoothly with the priority fee: a priority-fee fee (may be an MEV tax)";
      c.detail = `Same rule for everyone; ${pct(relBps(t0!, tT!, ref))} at a normal tip, ${pct(relBps(t0!, t5!, ref))} at 5x the tip`;
      return { check: c, kind: "priority", zeroMatchesQuote };
    }
    c.status = statusFor(Math.max(Math.abs(zero), maxTip), T.envFail, T.envWarn);
    c.title = "Switches to a different fee above a gas-price threshold";
    return { check: c, kind: "threshold", signal: zero > 0 ? "a low gas price" : undefined, zeroMatchesQuote };
  }
  if (zero !== 0) c.detail = `Output differs by ${Math.abs(zero).toFixed(2)} bps`;
  return { check: c, kind: "none", zeroMatchesQuote };
}

function roundTripCheck(byName: Map<string, HarnessRun>, h: HarnessOutput): Check {
  const buy = byName.get("round_trip:buy");
  const sq = byName.get("round_trip:sell_quote");
  const sell = byName.get("round_trip:sell");
  const c: Check = { id: "round_trip", status: "pass", title: "Buy then sell works", runs: ["round_trip:buy", "round_trip:sell_quote", "round_trip:sell"] };
  if (!buy || !buy.ok) {
    c.status = "skip";
    c.title = "Buying reverts, so the round trip was not tested";
    c.detail = decodeRevert(buy?.revertData).reason;
    return c;
  }
  if (!sell) {
    c.status = "skip";
    c.title = "The buy returned nothing to sell";
    return c;
  }
  if (!sell.ok) {
    const d = decodeRevert(sell.revertData);
    c.status = "fail";
    c.title = "Selling reverts after buying";
    c.detail = d.reason;
    c.data = { sellRevert: d.inner, sellQuoteOk: !!sq?.ok };
    return c;
  }
  const sold = BigInt(sell.amountOut);
  const amtIn = BigInt(h.amountIn ?? buy.amountIn);
  const lossBps = amtIn > 0n ? relBps(amtIn, sold, amtIn) : 0;
  c.data = { roundTripLossBps: lossBps };
  if (sq?.ok && BigInt(sq.amountOut) > 0n) {
    const g = gapBps(BigInt(sq.amountOut), sold);
    c.gapBps = g;
    const s = g < 0 ? "pass" : statusFor(g, T.sellFail, T.sellWarn);
    if (s !== "pass") {
      c.status = s;
      c.title = `Selling gets ${pct(g)} less than its own quote`;
      return c;
    }
  }
  const sl = statusFor(lossBps, T.roundTripLossFail, T.roundTripLossWarn);
  if (sl !== "pass") {
    c.status = sl;
    c.title = `A buy-then-sell round trip loses ${pct(lossBps)}`;
    return c;
  }
  c.detail = `Round trip cost ${pct(lossBps)} (fees and price impact)`;
  return c;
}

function lpCheck(h: HarnessOutput): Check {
  const lp = h.lp;
  const c: Check = { id: "lp_exit", status: "pass", title: "Liquidity can be withdrawn" };
  if (!lp || !lp.attempted) {
    c.status = "skip";
    c.title = "LP exit not tested (no position size fits this pool)";
    return c;
  }
  c.data = { ...lp };
  if (!lp.addOk) {
    c.status = "skip";
    c.title = "Direct liquidity adds are blocked, so the exit was not tested";
    c.detail = decodeRevert(lp.addRevert).reason;
    return c;
  }
  if (!lp.removeOk) {
    const d = decodeRevert(lp.removeRevert);
    c.status = "fail";
    c.title = "Liquidity can't be withdrawn: removing reverts";
    c.detail = d.reason;
    c.data = { ...lp, removeError: d.inner };
    return c;
  }
  const loss = (paid?: string, got?: string) => {
    const p = BigInt(paid ?? "0");
    const g = BigInt(got ?? "0");
    // 2 wei of rounding is normal for an add then remove.
    return p > 2n && g + 2n < p ? relBps(p, g, p) : 0;
  };
  const worst = Math.max(loss(lp.paid0, lp.got0), loss(lp.paid1, lp.got1));
  c.gapBps = worst;
  const s = statusFor(worst, T.lpFail, T.lpWarn);
  if (s !== "pass") {
    c.status = s;
    c.title = `Removing liquidity returns ${pct(worst)} less than was put in`;
  }
  return c;
}

function joinSignals(s: string[]): string {
  const parts = s.map((x) => `by ${x}`);
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

function summarize(x: {
  h: HarnessOutput;
  byName: Map<string, HarnessRun>;
  checks: Check[];
  qvt: Check;
  qvtGap: number | null;
  gas: { kind: GasKind; check: Check };
  signals: string[];
  rt: Check;
  lp: Check;
  swapRev: Check;
  grade: Grade;
}): string {
  const { h, byName, qvt, qvtGap, gas, signals, rt, lp, swapRev } = x;
  const qFee = feeText(impliedFee(h, byName.get("quote")));
  const tFee = feeText(impliedFee(h, byName.get("trade")));
  const parts: string[] = [];
  const detects = signals.length ? ` It detects quotes ${joinSignals(signals)}.` : " No single tested signal explains it.";

  if (qvt.status === "fail" || (qvt.status === "warn" && gas.kind !== "priority")) {
    parts.push(
      qFee && tFee && qvtGap !== null && qvtGap > T.gapFail
        ? `Quotes a ${qFee} fee but charges ${tFee} on real trades.${detects}`
        : `Real trades get ${pct(qvtGap ?? 0)} less than the quote.${detects}`,
    );
  } else if (swapRev.status === "fail") {
    parts.push(`Quotes succeed but real swaps revert (${swapRev.detail}).${signals.length ? ` Swaps only go through ${joinSignals(signals).replace(/^by /, "with ")}.` : ""}`);
  }
  if (rt.status === "fail") {
    if (rt.title.startsWith("Selling reverts")) {
      parts.push(
        parts.length
          ? "Selling back also reverts."
          : "Buying works and matches the quote, but selling back reverts: a honeypot.",
      );
    } else if (!parts.length) parts.push(`${rt.title}.`);
  }
  if (lp.status === "fail") {
    parts.push(
      parts.length
        ? "Liquidity can't be withdrawn either."
        : `Swaps are honest, but liquidity can't be withdrawn (removing reverts with ${String((lp.data as any)?.removeError ?? "an error")}): an LP trap.`,
    );
  }
  if (parts.length) return parts.join(" ");

  if (gas.kind === "priority" && gas.check.status === "warn") {
    return `Charges a fee that rises with the priority fee (${gas.check.detail?.replace(/^Same rule for everyone; /, "")}): may be an MEV tax. No sign of quote detection.`;
  }
  if (qvt.status === "error") return `${qvt.title}${qvt.detail ? ` (${qvt.detail})` : ""}. Graded WARN until a trade can be compared with its quote.`;
  const warns = x.checks.filter((c) => c.status === "warn" || c.status === "fail");
  const base = qFee
    ? `Charges the same ${qFee} fee to quotes and real trades under every condition tested.`
    : "Quotes and real trades match under every condition tested.";
  if (warns.length) return `${base} Warnings: ${warns.map((c) => c.title.toLowerCase()).join("; ")}.`;
  return base;
}
