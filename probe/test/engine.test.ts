// End-to-end through the Foundry harness in local mode (needs forge on PATH; ~1 s per bait after the first build).
import { describe, expect, it } from "vitest";
import { probe, type ProbeEvent } from "../src/engine.ts";

describe("engine in local mode", () => {
  it("quote liar FAILs and honest PASSes, with step and run events", async () => {
    const events: ProbeEvent[] = [];
    const liar = await probe({ chainId: 31337, localHook: "QuoteLiarHook" }, (e) => events.push(e));
    expect(liar.grade).toBe("FAIL");
    expect(liar.maxGapBps).toBeGreaterThan(1700);
    expect(liar.engine.mode).toBe("local");
    expect(events.filter((e) => e.type === "run").length).toBe(liar.runs.length);
    expect(events.some((e) => e.type === "step" && e.step.id === "grade" && e.step.status === "done")).toBe(true);
    expect(events.at(-1)?.type).toBe("done");

    const honest = await probe({ chainId: 31337, localHook: "HonestFeeHook" });
    expect(honest.grade).toBe("PASS");
    expect(honest.maxGapBps).toBe(0);
  }, 240_000);
});
