// Run a command, record every stdout/stderr chunk with its time offset (ms) for faithful replay.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const [out, cwd, ...cmd] = process.argv.slice(2);
const t0 = Date.now(); const chunks = [];
const p = spawn(cmd[0], cmd.slice(1), { cwd, env: { ...process.env, FORCE_COLOR: "1", COLUMNS: "110" } });
const rec = (d) => { const s = d.toString(); chunks.push([Date.now() - t0, s]); process.stdout.write(s); };
p.stdout.on("data", rec); p.stderr.on("data", rec);
p.on("close", (code) => { writeFileSync(out, JSON.stringify({ cmd: cmd.join(" "), code, chunks })); console.error(`\n[capture] exit ${code}, ${chunks.length} chunks, ${Date.now()-t0} ms`); });
