// Terminal output for the demo video: ANSI colors, no dependencies. Set NO_COLOR=1 to disable.
const on = !process.env.NO_COLOR && process.stdout.isTTY !== false;
const c = (code: string) => (s: string | number) => (on ? `\x1b[${code}m${s}\x1b[0m` : String(s));

export const bold = c("1");
export const dim = c("2");
export const red = c("31");
export const green = c("32");
export const yellow = c("33");
export const blue = c("34");
export const magenta = c("35");
export const cyan = c("36");
export const gray = c("90");
export const redBold = c("1;31");
export const greenBold = c("1;32");
export const inverse = c("7");

const pause = Number(process.env.DEMO_PAUSE_MS ?? 0);
export const beat = (ms = pause) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

export function banner(title: string, right = ""): void {
  const width = 78;
  const pad = Math.max(1, width - title.length - right.length - 4);
  console.log("");
  console.log(bold(cyan(`╭${"─".repeat(width - 2)}╮`)));
  console.log(bold(cyan("│ ")) + bold(title) + " ".repeat(pad) + dim(right) + bold(cyan(" │")));
  console.log(bold(cyan(`╰${"─".repeat(width - 2)}╯`)));
}

export function section(title: string, subtitle = ""): void {
  console.log("");
  console.log(bold(`━━ ${title} `) + dim("━".repeat(Math.max(2, 60 - title.length))) + (subtitle ? ` ${dim(subtitle)}` : ""));
}

export function step(msg: string): void {
  console.log(`  ${cyan("›")} ${msg}`);
}

export function info(msg: string): void {
  console.log(`    ${msg}`);
}

export function tool(name: string, args: string): void {
  console.log(`  ${magenta("⚙")} ${magenta(name)}${dim(`(${args})`)}`);
}

export function table(rows: string[][], indent = 4): void {
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => strip(r[i] ?? "").length)));
  for (const r of rows) {
    console.log(" ".repeat(indent) + r.map((cell, i) => cell + " ".repeat(widths[i] - strip(cell).length)).join("  "));
  }
}

export function gradeColor(grade: string | null | undefined): string {
  if (grade === "PASS") return greenBold("PASS");
  if (grade === "WARN") return yellow("WARN");
  if (grade === "FAIL") return redBold("FAIL");
  return gray(grade ?? "none");
}
