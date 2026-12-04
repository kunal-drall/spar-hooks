// End-to-end: the MCP server over stdio, talking to the mock engine. Run: npm test
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createMockEngine } from "../mock-engine/server.ts";
import { REPO_ROOT } from "../lib/deployments.ts";

const LIAR = "0x1111000000000000000000000000000000000080";
const HONEST = "0x2222000000000000000000000000000000000080";
const HONEYPOT = "0x3333000000000000000000000000000000000080";
const SPRT = "0x1111111111111111111111111111111111111111";
const ETH = "0x0000000000000000000000000000000000000000";
const key = (hooks: string, fee = 8388608) => ({ currency0: ETH, currency1: SPRT, fee, tickSpacing: 60, hooks });

let engine: ReturnType<typeof createMockEngine>;
let client: Client;

before(async () => {
  process.env.MOCK_PROBE_MS = "300";
  engine = createMockEngine();
  await new Promise<void>((r) => engine.listen(0, r));
  const port = (engine.address() as AddressInfo).port;
  client = new Client({ name: "spar-test", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", resolve(REPO_ROOT, "agent/mcp/server.ts")],
      env: { ...process.env, SPAR_ENGINE_URL: `http://127.0.0.1:${port}`, SPAR_GUARDED_SWAP: "", SPAR_DEPLOYMENTS: "/nonexistent" } as Record<string, string>,
      stderr: "ignore",
    }),
  );
});

after(async () => {
  await client?.close();
  engine?.close();
});

function payload(r: unknown): { head: string; data: any } {
  const text = (r as { content: Array<{ text: string }> }).content[0].text;
  const i = text.indexOf("\n\n");
  return { head: text.slice(0, i), data: i >= 0 && text.slice(i + 2).startsWith("{") ? JSON.parse(text.slice(i + 2)) : null };
}

test("lists the three tools with pre-swap instructions", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["spar_check_hook", "spar_get_verdict", "spar_preflight_route"]);
  const pre = tools.find((t) => t.name === "spar_preflight_route")!;
  assert.match(pre.description!, /ALWAYS call this before/);
});

test("spar_check_hook: liar hook fails with the exposing variant", async () => {
  const { head, data } = payload(await client.callTool({ name: "spar_check_hook", arguments: { chainId: 31337, hook: LIAR } }));
  assert.match(head, /^FAIL \(DO_NOT_ROUTE\)/);
  assert.equal(data.grade, "FAIL");
  assert.equal(data.maxGapBps, 1773);
  assert.ok(["trade:gasPrice=0", "trade:sender=quoter"].includes(data.exposingVariant.run));
  assert.match(data.reportUrl, /\/report\/31337\/0x1111/);
});

test("spar_check_hook: honest hook passes", async () => {
  const { data } = payload(await client.callTool({ name: "spar_check_hook", arguments: { chainId: 31337, hook: HONEST } }));
  assert.equal(data.grade, "PASS");
  assert.equal(data.action, "ROUTE_OK");
  assert.equal(data.exposingVariant, null);
});

test("spar_get_verdict: honeypot", async () => {
  const { data } = payload(await client.callTool({ name: "spar_get_verdict", arguments: { chainId: 31337, hook: HONEYPOT } }));
  assert.equal(data.onchain.grade, "FAIL");
  assert.equal(data.action, "DO_NOT_ROUTE");
  assert.match(data.latestReport.summary, /honeypot/);
});

test("spar_preflight_route: refuses liar hop, clears honest and hookless hops", async () => {
  const bad = payload(
    await client.callTool({
      name: "spar_preflight_route",
      arguments: { chainId: 31337, hops: [{ poolKey: key(HONEST), zeroForOne: true }, { poolKey: key(LIAR), zeroForOne: false }] },
    }),
  );
  assert.match(bad.head, /^REFUSE/);
  assert.equal(bad.data.ok, false);
  assert.equal(bad.data.hops[0].guardedSwapWouldRefuse, false);
  assert.equal(bad.data.hops[1].guardedSwapWouldRefuse, true);
  assert.equal(bad.data.hops[1].refusal, "HookNotCleared");

  const good = payload(
    await client.callTool({
      name: "spar_preflight_route",
      arguments: { chainId: 31337, hops: [{ poolKey: key(HONEST), zeroForOne: true }, { poolKey: key(ETH, 3000), zeroForOne: true }] },
    }),
  );
  assert.equal(good.data.ok, true);
  assert.equal(good.data.decision, "ROUTE_OK");
  assert.equal(good.data.hops[1].needsVerdict, false);
});

test("spar_preflight_route: unknown swap-touching hook is refused (fail closed)", async () => {
  const unknown = "0x4444000000000000000000000000000000000080";
  const r = payload(
    await client.callTool({ name: "spar_preflight_route", arguments: { chainId: 31337, hops: [{ poolKey: key(unknown), zeroForOne: true }] } }),
  );
  assert.equal(r.data.ok, false);
  assert.equal(r.data.hops[0].grade, null);
});
