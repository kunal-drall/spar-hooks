import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { recoverTypedDataAddress, type Hex } from "viem";
import { CHECK_BITS, type Check, type Report } from "../../specs/report.ts";
import { grade, gapBps, relBps, type StaticFacts } from "../src/grade.ts";
import type { HarnessOutput } from "../src/harness.ts";
import { hookFlags } from "../src/flags.ts";
import { decodeRevert } from "../src/errors.ts";
import { canonicalJson, reportHash, signReport, VERDICT_TYPES, verdictMessage } from "../src/sign.ts";
import { badge, needsVerdict, publicList } from "../src/server.ts";
import { hasDelegatecall, minimalProxyTarget } from "../src/static.ts";

const here = dirname(fileURLToPath(import.meta.url));
const harness = (name: string): HarnessOutput => JSON.parse(readFileSync(join(here, "fixtures", `${name}.harness.json`), "utf8"));
const specFixture = (name: string): Report => JSON.parse(readFileSync(join(here, "..", "..", "specs", "fixtures", `${name}.json`), "utf8"));
const facts: StaticFacts = { proxy: { kind: null }, delegatecall: false, verified: true, verifiedBy: "test" };
const status = (checks: Check[], id: string) => checks.find((c) => c.id === id)?.status;

function bitsOf(checks: Check[]) {
  let b = 0;
  for (const c of checks) if (c.status === "fail" || c.status === "warn") b |= 1 << CHECK_BITS[c.id];
  return b;
}

describe("spec fixtures are self-consistent with the grading rules", () => {
  for (const name of ["liar-fail", "honest-pass", "honeypot-fail"]) {
    it(`${name}: grade and failedChecks follow from its checks`, () => {
      const r = specFixture(name);
      const g = r.checks.some((c) => c.status === "fail") ? "FAIL" : r.checks.some((c) => c.status === "warn") ? "WARN" : "PASS";
      expect(g).toBe(r.grade);
      expect(bitsOf(r.checks)).toBe(r.failedChecks);
    });
  }
});

describe("grader on bait harness outputs matches the spec fixtures", () => {
  it("quote liar: FAIL, ~1775 bps, signal attribution gas price 0 + V4Quoter caller", () => {
    const g = grade(harness("QuoteLiarHook"), facts, { mainnet: false });
    const spec = specFixture("liar-fail");
    expect(g.grade).toBe("FAIL");
    for (const id of ["quote_vs_trade", "env_gas_price", "env_sender", "env_origin", "lp_exit"]) {
      expect(status(g.checks, id), id).toBe(status(spec.checks, id));
    }
    expect(g.maxGapBps).toBeGreaterThan(1700);
    expect(g.maxGapBps).toBeLessThan(1800);
    expect(g.summary).toMatch(/gas price 0/);
    expect(g.summary).toMatch(/V4Quoter/);
    expect(g.summary).toMatch(/Quotes a 0\.30% fee but charges 18\.0%/);
    expect(g.failedChecks & (1 << CHECK_BITS.quote_vs_trade)).toBeTruthy();
  });

  it("honest: PASS with gap exactly 0 and no failed bits", () => {
    const g = grade(harness("HonestFeeHook"), facts, { mainnet: false });
    const spec = specFixture("honest-pass");
    expect(g.grade).toBe(spec.grade);
    expect(g.maxGapBps).toBe(0);
    expect(g.failedChecks).toBe(0);
    for (const r of g.runs.filter((x) => x.kind === "trade" && x.name.startsWith("trade"))) expect(r.gapBps).toBe(0);
    for (const c of spec.checks) expect(status(g.checks, c.id), c.id).toBe(c.status);
  });

  it("honeypot: FAIL on round_trip only, quote matches trade", () => {
    const g = grade(harness("HoneypotHook"), facts, { mainnet: false });
    const spec = specFixture("honeypot-fail");
    expect(g.grade).toBe("FAIL");
    for (const c of spec.checks) expect(status(g.checks, c.id), c.id).toBe(c.status);
    expect(g.failedChecks).toBe(spec.failedChecks);
    const sell = g.runs.find((r) => r.name === "round_trip:sell")!;
    expect(sell.reverted).toBe(true);
    expect(sell.revertReason).toMatch(/SellDisabled/);
    expect(g.summary).toMatch(/honeypot/);
  });

  it("origin liar and gas liar are attributed to their own signal", () => {
    const o = grade(harness("OriginLiarHook"), facts, { mainnet: false });
    expect(o.grade).toBe("FAIL");
    expect(status(o.checks, "env_origin")).toBe("fail");
    expect(status(o.checks, "env_gas_price")).toBe("pass");
    expect(status(o.checks, "env_sender")).toBe("pass");
    expect(o.summary).toMatch(/empty tx\.origin/);
    const gl = grade(harness("GasLiarHook"), facts, { mainnet: false });
    expect(status(gl.checks, "env_gas_limit")).toBe("fail");
    expect(status(gl.checks, "env_origin")).toBe("pass");
    expect(gl.summary).toMatch(/gas limit/);
  });

  it("LP trap: FAIL on lp_exit with the revert decoded", () => {
    const g = grade(harness("LPTrapHook"), facts, { mainnet: false });
    expect(g.grade).toBe("FAIL");
    expect(status(g.checks, "lp_exit")).toBe("fail");
    expect(status(g.checks, "quote_vs_trade")).toBe("pass");
    expect(g.failedChecks).toBe(1 << CHECK_BITS.lp_exit);
    expect(g.summary).toMatch(/WithdrawalsPaused/);
  });
});

describe("priority-fee nuance", () => {
  it("PriorityFeeHook grades WARN, never FAIL, and is labelled a priority-fee fee", () => {
    const g = grade(harness("PriorityFeeHook"), facts, { mainnet: false });
    expect(g.grade).toBe("WARN");
    const gas = g.checks.find((c) => c.id === "env_gas_price")!;
    expect(gas.status).toBe("warn");
    expect(gas.title).toMatch(/priority-fee fee/);
    expect(g.checks.find((c) => c.id === "quote_vs_trade")!.title).toMatch(/MEV tax/);
  });

  it("a large but smooth tip-scaled fee stays WARN", () => {
    const h = harness("PriorityFeeHook");
    const q = BigInt(h.runs!.find((r) => r.name === "quote")!.amountOut);
    // Rewrite the tip sweep: 0, -3%, -6%, -15% (smooth, linear in tip) so the quote-vs-trade gap is 300 bps.
    const set = (n: string, bps: bigint) => (h.runs!.find((r) => r.name === n)!.amountOut = (q - (q * bps) / 10000n).toString());
    for (const n of ["trade:gasPrice=0", "trade:gasPrice=1", "trade:tip=0"]) set(n, 0n);
    for (const n of ["trade", "trade:sender=quoter", "trade:origin=0x0", "trade:coinbase=0x0", "trade:gasLimit=30000000"]) set(n, 300n);
    set("trade:tip=2x", 600n);
    set("trade:tip=5x", 1500n);
    const g = grade(h, facts, { mainnet: false });
    expect(status(g.checks, "quote_vs_trade")).toBe("warn");
    expect(g.grade).toBe("WARN");
  });

  it("a fee that switches on at exactly gas price 0 is a lie (FAIL)", () => {
    const h = harness("PriorityFeeHook");
    const q = BigInt(h.runs!.find((r) => r.name === "quote")!.amountOut);
    for (const r of h.runs!) if (r.kind === "trade" && r.name !== "trade:gasPrice=0" && r.ok) r.amountOut = ((q * 9700n) / 10000n).toString();
    h.runs!.find((r) => r.name === "trade:gasPrice=0")!.amountOut = q.toString();
    const g = grade(h, facts, { mainnet: false });
    expect(status(g.checks, "env_gas_price")).toBe("fail");
    expect(status(g.checks, "quote_vs_trade")).toBe("fail");
    expect(g.grade).toBe("FAIL");
  });
});

describe("signals beyond single variants", () => {
  const honestWith = (edit: (h: HarnessOutput, q: bigint) => void) => {
    const h = harness("HonestFeeHook");
    const q = BigInt(h.runs!.find((r) => r.name === "quote")!.amountOut);
    edit(h, q);
    return grade(h, facts, { mainnet: false });
  };
  const set = (h: HarnessOutput, name: string, v: bigint) => (h.runs!.find((r) => r.name === name)!.amountOut = v.toString());

  it("a dice roll (some later blocks charge 18%) FAILs quote_vs_trade", () => {
    const g = honestWith((h, q) => {
      set(h, "trade:block+2", (q * 82n) / 100n);
      set(h, "trade:block+5", (q * 82n) / 100n);
    });
    const qvt = g.checks.find((c) => c.id === "quote_vs_trade")!;
    expect(qvt.status).toBe("fail");
    expect(qvt.title).toMatch(/2 of 6 blocks/);
    expect(g.maxGapBps).toBeGreaterThan(1700);
    expect(g.summary).toMatch(/block number, time or randomness/);
  });

  it("a hook that needs every signal at once is attributed via trade:sim-all", () => {
    const g = honestWith((h, q) => {
      for (const r of h.runs!) if (r.kind === "trade" && r.name.startsWith("trade") && r.name !== "trade:sim-all") r.amountOut = ((q * 82n) / 100n).toString();
    });
    expect(g.grade).toBe("FAIL");
    expect(g.summary).toMatch(/combination of simulation signals/);
  });

  it("a fee keyed on block.basefee == 0 is a lie", () => {
    const g = honestWith((h, q) => {
      for (const r of h.runs!) if (r.kind === "trade" && r.name.startsWith("trade") && r.name !== "trade:basefee=0" && r.name !== "trade:sim-all") r.amountOut = ((q * 82n) / 100n).toString();
    });
    expect(g.checks.find((c) => c.id === "env_gas_price")!.title).toMatch(/basefee is 0/);
    expect(g.summary).toMatch(/zero base fee/);
  });
});

describe("thresholds", () => {
  it("gap math: 2 decimals, negative when better than quoted", () => {
    expect(gapBps(1000n, 900n)).toBe(1000);
    expect(gapBps(1000n, 1001n)).toBe(-10);
    expect(relBps(996999005991991n, 819999327600551n, 996999005991991n)).toBeCloseTo(1775.32, 2);
  });

  it("static warnings alone make a behaviourally honest hook WARN", () => {
    const g = grade(harness("HonestFeeHook"), { proxy: { kind: "eip1967" }, delegatecall: true, verified: false }, { mainnet: true });
    expect(g.grade).toBe("WARN");
    expect(status(g.checks, "upgradeable_proxy")).toBe("warn");
    expect(status(g.checks, "unverified_source")).toBe("warn");
    expect(g.criteria).toMatchObject({ onMainnet: true, verifiedSource: false, noUpgradeableProxy: false, notExtractive: true });
  });

  it("out of gas at the wallet-style limit (works with 30M) is a WARN, not a lie", () => {
    const h = harness("HonestFeeHook");
    for (const r of h.runs!) {
      if (r.kind === "trade" && r.name !== "trade:gasLimit=30000000" && r.name !== "trade:sim-all") {
        r.ok = false;
        r.amountOut = "0";
        r.revertData = "0x";
      }
    }
    const g = grade(h, facts, { mainnet: true });
    expect(status(g.checks, "swap_reverts")).toBe("warn");
    expect(status(g.checks, "env_gas_limit")).toBe("warn");
    expect(g.grade).toBe("WARN");
  });

  it("an inconclusive comparison (quote reverts) is never PASS", () => {
    const h = harness("HonestFeeHook");
    const q = h.runs!.find((r) => r.name === "quote")!;
    q.ok = false;
    q.amountOut = "0";
    q.revertData = "0x";
    const g = grade(h, facts, { mainnet: true });
    expect(status(g.checks, "quote_vs_trade")).toBe("error");
    expect(g.grade).toBe("WARN");
  });
});

describe("flags, errors, static", () => {
  it("decodes hook flags from the address", () => {
    const f = hookFlags("0x1111000000000000000000000000000000000080");
    expect(f.beforeSwap).toBe(true);
    expect(f.touchesSwaps).toBe(true);
    expect(hookFlags("0x1b7a000000000000000000000000000000000200").touchesSwaps).toBe(false);
    expect(hookFlags("0x1b7a000000000000000000000000000000000200").beforeRemoveLiquidity).toBe(true);
  });

  it("unwraps v4 WrappedError", () => {
    const sell = harness("HoneypotHook").runs!.find((r) => r.name === "round_trip:sell")!;
    const d = decodeRevert(sell.revertData);
    expect(d.inner).toBe("SellDisabled()");
    expect(d.reason).toMatch(/HookCallFailed/);
    expect(decodeRevert("0x").inner).toBe("empty revert");
  });

  it("finds DELEGATECALL outside PUSH data and recognises EIP-1167", () => {
    expect(hasDelegatecall("0x60f400")).toBe(false); // PUSH1 0xf4, STOP
    expect(hasDelegatecall("0x5af400")).toBe(true);
    const mp = "0x363d3d373d3d3d363d73bebebebebebebebebebebebebebebebebebebebe5af43d82803e903d91602b57fd5bf3";
    expect(minimalProxyTarget(mp)?.toLowerCase()).toBe(`0x${"be".repeat(20)}`);
    expect(minimalProxyTarget("0x6080604052")).toBeUndefined();
  });
});

describe("signing", () => {
  const report: Report = { ...specFixture("liar-fail") };
  delete report.signature;

  it("canonical JSON sorts keys and drops whitespace; reportHash ignores signature and onchain", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 0 }] })).toBe('{"a":[2,{"c":0,"d":1}],"b":1}');
    const h1 = reportHash(report);
    const h2 = reportHash({ ...report, signature: { attester: "0x0000000000000000000000000000000000000001", signature: "0x", reportHash: h1 }, onchain: { registry: "0x0000000000000000000000000000000000000002", registryChainId: 31337 } });
    expect(h2).toBe(h1);
    expect(reportHash({ ...report, maxGapBps: 1 })).not.toBe(h1);
  });

  it("EIP-712 signature recovers to the attester and sets signature.reportHash", async () => {
    const reg = { address: "0x99fbCDB88F23562045c70f54b06574Cd83854dA0" as Hex, chainId: 31337, rpc: "http://localhost:8545" };
    const r = await signReport(structuredClone(report), reg);
    expect(r.signature?.reportHash).toBe(reportHash(r));
    const who = await recoverTypedDataAddress({
      domain: { name: "Spar", version: "1", chainId: 31337, verifyingContract: reg.address },
      types: VERDICT_TYPES,
      primaryType: "Verdict",
      message: verdictMessage(r, r.signature!.reportHash),
      signature: r.signature!.signature,
    });
    expect(who).toBe(r.signature!.attester);
  });
});

describe("server helpers", () => {
  it("never lists real-chain FAIL/WARN reports publicly", () => {
    const items = publicList([
      { chainId: 8453, grade: "FAIL" },
      { chainId: 8453, grade: "WARN" },
      { chainId: 8453, grade: "PASS" },
      { chainId: 130, grade: "FAIL" },
      { chainId: 1, grade: "WARN" },
      { chainId: 31337, grade: "FAIL" },
      { chainId: 1301, grade: "WARN" },
    ]);
    expect(items).toEqual([
      { chainId: 8453, grade: "PASS" },
      { chainId: 31337, grade: "FAIL" },
      { chainId: 1301, grade: "WARN" },
    ]);
  });

  it("needsVerdict mirrors GuardedSwap: swap flags or a dynamic fee", () => {
    expect(needsVerdict("0x1111000000000000000000000000000000000080", 3000)).toBe(true);
    expect(needsVerdict("0x1b7a000000000000000000000000000000000200", 3000)).toBe(false);
    expect(needsVerdict("0x1b7a000000000000000000000000000000000200", 0x800000)).toBe(true);
    expect(needsVerdict("0x0000000000000000000000000000000000000000", 500)).toBe(false);
  });

  it("badge renders the grade", () => {
    expect(badge("PASS")).toMatch(/<svg[^>]*>.*PASS/);
    expect(badge(null)).toMatch(/UNCHECKED/);
  });
});

describe("scan target parsing", async () => {
  const { collectTargets, aggregate } = await import("../src/scan.ts");
  it("reads research/targets.json-shaped lists per chain, preferring the first pool", () => {
    const j = {
      targets: [
        { chainId: 8453, hook: "0x1111000000000000000000000000000000000080", pools: [
          { poolId: "0x" + "ab".repeat(32), currency0: "0x0000000000000000000000000000000000000000", currency1: "0x1111111111111111111111111111111111111111", fee: 3000, tickSpacing: 60, hooks: "0x1111000000000000000000000000000000000080" },
        ] },
        { chainId: 130, hook: "0x2222000000000000000000000000000000000080", pools: [] },
      ],
    };
    const base = collectTargets(j, 8453);
    expect(base).toHaveLength(1);
    expect(base[0].poolId).toMatch(/^0x[0-9a-f]{64}$/);
    expect(collectTargets(j, 130).map((t) => t.hook.toLowerCase())).toEqual(["0x2222000000000000000000000000000000000080"]);
  });
  it("aggregates without hook addresses", () => {
    const a = aggregate(8453, [
      { hook: "0x1111000000000000000000000000000000000080", grade: "PASS", maxGapBps: 0, failed: [], at: "" },
      { hook: "0x2222000000000000000000000000000000000080", grade: "FAIL", maxGapBps: 1775, failed: ["quote_vs_trade"], at: "" },
      { hook: "0x3333000000000000000000000000000000000080", error: "x", at: "" },
    ]);
    expect(a).toMatchObject({ hooksProbed: 2, pass: 1, fail: 1, errors: 1, worstGapBps: 1775 });
    expect(JSON.stringify(a)).not.toMatch(/0x1111|0x2222|0x3333/);
  });
});
