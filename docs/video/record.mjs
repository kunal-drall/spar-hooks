// Records the demo: real app on the local fork + cards, captions overlaid in-page, frames via CDP screencast.
import { chromium } from "playwright";
import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
const APP = "http://localhost:5173";
const CARDS = "file://" + new URL("./cards/", import.meta.url).pathname + "";
const LIAR = "/hook/31337/0xb7dead1708b5c2cf1415e4f20f887b7579478080";
rmSync("frames", { recursive: true, force: true }); mkdirSync("frames");
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1536, height: 864 }, deviceScaleFactor: 1.25 });
await ctx.addInitScript(() => {
  window.__cap = (text) => {
    let el = document.getElementById("__cap");
    if (!el) {
      el = document.createElement("div"); el.id = "__cap";
      el.style.cssText = "position:fixed;left:50%;bottom:30px;transform:translateX(-50%);max-width:1240px;z-index:2147483647;" +
        "background:rgba(23,21,15,.94);color:#f1efe6;font:500 25px/1.4 'IBM Plex Sans',Arial,sans-serif;padding:14px 26px;" +
        "border-left:7px solid #e8b400;box-shadow:0 6px 24px rgba(0,0,0,.25);transition:opacity .35s;opacity:0;pointer-events:none";
      (document.body || document.documentElement).appendChild(el);
    }
    if (!text) { el.style.opacity = 0; return; }
    el.textContent = text; el.style.opacity = 1;
  };
});
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
const frames = []; let n = 0;
cdp.on("Page.screencastFrame", async (f) => {
  const file = `frames/${String(n++).padStart(6, "0")}.jpg`;
  writeFileSync(file, Buffer.from(f.data, "base64"));
  frames.push([file, f.metadata.timestamp]);
  cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
});
const wait = (s) => page.waitForTimeout(s * 1000);
const cap = (t) => page.evaluate((t) => window.__cap(t), t);
const go = async (url) => { await page.goto(url, { waitUntil: "load" }); };
const scrollTo = (y, ms) => page.evaluate(([y, ms]) => new Promise((r) => {
  const y0 = scrollY, t0 = performance.now(), e = (x) => x < .5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
  const step = (t) => { const k = Math.min(1, (t - t0) / ms); scrollTo(0, y0 + (y - y0) * e(k)); k < 1 ? requestAnimationFrame(step) : r(); };
  requestAnimationFrame(step);
}), [y, ms]);
const yOf = (sel) => page.evaluate((s) => { const e = [...document.querySelectorAll("h1,h2,h3")].find((x) => x.textContent.trim().startsWith(s)); return e ? e.getBoundingClientRect().top + scrollY - 90 : 0; }, sel);

// Pre-warm app pages (fonts, lazy chunks) before recording.
await go(APP + "/"); await go(APP + "/agents"); await go(CARDS + "title.html"); await wait(1.5);
const T0 = Date.now() / 1000;
await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });

// 1. Title
await page.evaluate(() => { document.body.style.opacity = 0.999; }); await wait(7);
// 2. Problem
await go(CARDS + "problem.html"); await wait(19);
// 3. Landing: the crash test
await go(APP + "/"); await wait(0.5);
await cap("Spar runs the same swap twice on a fork: once the way a quote runs, once as a real trade."); await wait(6);
await cap("Our bait hook quotes a 0.30% fee and charges 18%. The gap: 1,775 basis points."); await wait(6);
const statsY = await yOf("Real hooks"); await scrollTo(statsY, 1600);
await cap("We also probed 108 live hooks on forks of Base, Unichain and Ethereum, read-only: no false FAILs, and all 21 known-good hooks passed."); await wait(8);
// 4. Live probe of the liar
await go(APP + LIAR + "?run=1");
await cap("A live probe of that hook on the local fork. Nothing here is sped up."); await wait(5);
await cap("Spar changes one thing at a time. With gas price 0, base fee 0 or the quoter as caller, the hook is honest. In a real trade it takes 18%."); await wait(8);
await scrollTo(await yOf("Verdict"), 1400);
await cap("Verdict: FAIL, and the report says which signal exposed the hook."); await wait(6);
await scrollTo(await yOf("Every run"), 1600); await wait(4);
await scrollTo(await yOf("On-chain verdict"), 2200);
await cap("The report is signed (EIP-712). Its hash goes into VerdictRegistry, tied to the hook's code hash."); await wait(7);
await scrollTo(await yOf("For agents"), 1800);
await cap("Agents get the same verdict over HTTP or as an MCP tool call."); await wait(5);
// 5. Trading agent (recorded terminal run)
await go(CARDS + "term.html"); await wait(0.8);
const data = JSON.parse(readFileSync("trader.json", "utf8"));
await page.evaluate((d) => window.__play(d), data);
await page.waitForFunction(() => window.__done === true, null, { timeout: 180000 });
// 6. Code
await go(CARDS + "code.html");
await cap("GuardedSwap checks every hop: a hook that can touch swaps needs a PASS, and its code must still be the code that was probed."); await wait(11);
// 7. Agents page
await go(APP + "/agents");
await cap("For agents: an MCP server and a hook-vetting skill. For hook teams: a CLI, a public report and a badge. For routers: an API and on-chain preflight."); await wait(5);
await scrollTo(900, 2500); await wait(3);
// 8. Close
await go(CARDS + "close.html"); await wait(9);

const T1 = Date.now() / 1000;
await cdp.send("Page.stopScreencast"); await b.close();
// Concat list with per-frame durations (screencast only sends frames when the page repaints).
let list = "";
frames.sort((a, b) => a[1] - b[1]);
for (let i = 0; i < frames.length; i++) {
  const next = i + 1 < frames.length ? frames[i + 1][1] : frames[i][1] + Math.max(0.1, T1 - frames[i][1] - 0);
  list += `file '${frames[i][0]}'\nduration ${Math.max(0.001, next - frames[i][1]).toFixed(4)}\n`;
}
list += `file '${frames[frames.length - 1][0]}'\n`;
writeFileSync("frames.txt", list);
console.log(`frames ${frames.length}, recorded ${(T1 - T0).toFixed(1)} s`);
