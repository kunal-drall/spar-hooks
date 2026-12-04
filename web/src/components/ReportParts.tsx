import { useEffect, useState } from "react";
import type { ProbeStep, Report, Run } from "../../../specs/report";
import {
  ENGINE_URL,
  badgeUrl,
  getVerdict,
  gradeName,
  reportJsonUrl,
  reportPageUrl,
  type Mode,
  type OnchainVerdict,
} from "../api";
import {
  CHECK_LABELS,
  STATUS_WORD,
  describeRun,
  failedCheckIds,
  fmtAmount,
  fmtDate,
  fmtDuration,
  fmtInt,
  outToken,
  runInsight,
  shortHex,
} from "../format";
import { CopyBlock, CopyButton, GradeChip, GradeStamp, StatusIcon } from "./bits";

// ---------- Progress ----------

export function StepList({ steps }: { steps: ProbeStep[] }) {
  return (
    <ol className="steps">
      {steps.map((s) => (
        <li key={s.id} className="step" data-status={s.status}>
          <span className="step-mark" aria-hidden="true">
            {s.status === "done" ? "✓" : s.status === "error" ? "✕" : s.status === "skip" ? "–" : ""}
          </span>
          <span className="step-text">
            <span className="step-label">{s.label}</span>
            {s.detail && <span className="step-detail">{s.detail}</span>}
          </span>
          <span className="visually-hidden">
            {s.status === "running" ? "running" : s.status === "pending" ? "waiting" : s.status}
          </span>
        </li>
      ))}
    </ol>
  );
}

export function ProbeProgress({
  steps,
  runs,
  elapsedMs,
  report,
}: {
  steps: ProbeStep[];
  runs: Run[];
  elapsedMs: number;
  report: Report | null;
}) {
  const done = steps.filter((s) => s.status === "done" || s.status === "skip").length;
  const current = steps.find((s) => s.status === "running");
  return (
    <section className="progress panel" aria-labelledby="progress-h" aria-busy={!report}>
      <div className="panel-head">
        <h2 id="progress-h">{report ? "Probe finished" : "Probing"}</h2>
        <span className="progress-meta num" aria-live="off">
          {done} of {steps.length} steps, {fmtDuration(report ? report.durationMs : elapsedMs)}
        </span>
      </div>
      <div className="progress-bar" aria-hidden="true">
        <span style={{ transform: `scaleX(${done / steps.length})` }} />
      </div>
      <p className="visually-hidden" aria-live="polite">
        {report ? "Probe finished." : current ? current.label : ""}
      </p>
      <div className="progress-grid">
        <StepList steps={steps} />
        <div className="progress-runs">
          <h3 className="small-h">Runs so far</h3>
          {runs.length === 0 ? (
            <p className="muted small">Waiting for the first quote.</p>
          ) : (
            <ul className="run-feed">
              {runs.map((r) => (
                <li key={r.name}>
                  <code>{r.name}</code>
                  <span className="num">
                    {r.reverted ? "reverted" : r.gapBps === null ? "baseline" : `${fmtInt(r.gapBps)} bps`}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}

// ---------- Verdict ----------

export function VerdictCard({ report }: { report: Report }) {
  const failed = report.checks.filter((c) => c.status === "fail").length;
  const warned = report.checks.filter((c) => c.status === "warn").length;
  return (
    <div className="verdict" data-grade={report.grade}>
      <div className="verdict-stamp">
        <GradeStamp grade={report.grade} />
      </div>
      <div className="verdict-body">
        <p className="verdict-summary">{report.summary}</p>
        <dl className="verdict-facts">
          <div>
            <dt>Worst gap</dt>
            <dd className={`num verdict-gap${report.maxGapBps > 100 ? " t-fail" : report.maxGapBps > 10 ? " t-warn" : ""}`}>
              {fmtInt(report.maxGapBps)} bps
            </dd>
          </div>
          <div>
            <dt>Checks failed</dt>
            <dd className="num">{failed}</dd>
          </div>
          <div>
            <dt>Warnings</dt>
            <dd className="num">{warned}</dd>
          </div>
        </dl>
      </div>
    </div>
  );
}

/** Failures the quote-vs-trade bars can't show: honeypots, LP traps, reverts. */
export function TrapCallout({ report }: { report: Report }) {
  const traps = report.checks.filter(
    (c) => (c.status === "fail" || c.status === "warn") && !c.id.startsWith("env_") && c.id !== "quote_vs_trade",
  );
  if (traps.length === 0) return null;
  return (
    <div className="trap">
      <div className="trap-stripe" aria-hidden="true" />
      <div className="trap-body">
        <p className="trap-lead">
          {report.checks.find((c) => c.id === "quote_vs_trade")?.status === "pass"
            ? "The trade matched its quote, but:"
            : "Also found:"}
        </p>
        <ul>
          {traps.map((c) => {
            const reverted = report.runs.find((r) => c.runs?.includes(r.name) && r.reverted);
            return (
              <li key={c.id}>
                <strong>{c.title}.</strong>{" "}
                {reverted && (
                  <span className="muted">
                    <code>{reverted.name}</code> reverted{reverted.revertReason ? ` with ${reverted.revertReason}` : ""}.
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}

// ---------- Runs table ----------

export function RunsTable({ report }: { report: Report }) {
  return (
    <div className="table-wrap">
      <table className="data-table runs-table">
        <caption className="visually-hidden">
          Every run of the swap, what changed, what came out, and the gap against the quote
        </caption>
        <thead>
          <tr>
            <th scope="col">Run</th>
            <th scope="col">What changed</th>
            <th scope="col" className="r">
              Amount out
            </th>
            <th scope="col" className="r">
              Gap
            </th>
          </tr>
        </thead>
        <tbody>
          {report.runs.map((run) => {
            const ins = runInsight(report, run);
            const tok = outToken(report, run);
            const bad = run.reverted || (run.gapBps !== null && run.gapBps > 100);
            return (
              <tr key={run.name} className={ins.exposes ? "is-exposing" : undefined}>
                <th scope="row">
                  <code className="run-name">{run.name}</code>
                </th>
                <td data-label="What changed">
                  <span className="run-desc">{describeRun(run)}</span>
                  {ins.note && <span className="run-note">{ins.note}</span>}
                </td>
                <td className="r num" data-label="Amount out">
                  {run.reverted ? (
                    <span className="t-fail" title={run.revertReason}>
                      reverted{run.revertReason ? `: ${run.revertReason}` : ""}
                    </span>
                  ) : (
                    <span title={`${run.amountOut} raw units`}>
                      {fmtAmount(run.amountOut, tok.decimals)} <span className="muted">{tok.symbol}</span>
                    </span>
                  )}
                </td>
                <td className={`r num${bad ? " t-fail" : ""}`} data-label="Gap">
                  {run.gapBps === null ? (run.kind === "quote" ? "baseline" : "n/a") : `${fmtInt(run.gapBps)} bps`}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ---------- Checks and criteria ----------

export function ChecksList({ report }: { report: Report }) {
  const order = { fail: 0, warn: 1, error: 2, pass: 3, skip: 4 } as const;
  const checks = [...report.checks].sort((a, b) => order[a.status] - order[b.status]);
  return (
    <ul className="checks">
      {checks.map((c) => (
        <li key={c.id} className="check" data-status={c.status}>
          <StatusIcon status={c.status} label={STATUS_WORD[c.status]} />
          <div className="check-body">
            <div className="check-top">
              <span className="check-name">{CHECK_LABELS[c.id] ?? c.id}</span>
              {c.gapBps !== undefined && <span className="num check-gap">{fmtInt(c.gapBps)} bps</span>}
            </div>
            <p className="check-title">{c.title}</p>
            {c.detail && <p className="check-detail">{c.detail}</p>}
          </div>
        </li>
      ))}
    </ul>
  );
}

const CRITERIA: { key: keyof Report["criteria"]; label: string; note: string }[] = [
  { key: "notExtractive", label: "Not extractive", note: "Spar's behavioural test: quote vs trade, round trip, LP exit" },
  { key: "verifiedSource", label: "Verified source", note: "Sourcify or a block explorer" },
  { key: "noUpgradeableProxy", label: "Not an upgradeable proxy", note: "EIP-1967 slots, beacons, mutable delegatecall" },
  { key: "noCustomCalldata", label: "Works without custom hookData", note: "A plain swap with empty hookData succeeds" },
  { key: "onMainnet", label: "Deployed on a mainnet", note: "Uniswap routes mainnet hooks only" },
];

export function CriteriaList({ report }: { report: Report }) {
  return (
    <ul className="criteria">
      {CRITERIA.map((c) => {
        const v = report.criteria[c.key];
        const status = v === true ? "pass" : v === false ? "fail" : "skip";
        return (
          <li key={c.key} className="criterion">
            <StatusIcon status={status} label={v === true ? "Meets" : v === false ? "Does not meet" : "Not tested"} />
            <div>
              <span className="criterion-label">{c.label}</span>
              <span className="criterion-note">
                {v === null ? "Not tested. " : ""}
                {c.note}
              </span>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

// ---------- On-chain verdict ----------

const isZeroHex = (h?: string) => !h || /^0x0*$/i.test(h);

function unixToIso(v: number | string | undefined): string | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toISOString();
}

export function OnchainStatus({ mode, report }: { mode: Mode; report: Report }) {
  const [state, setState] = useState<
    { kind: "loading" } | { kind: "none" } | { kind: "error"; message: string } | { kind: "ok"; v: OnchainVerdict }
  >({ kind: "loading" });

  useEffect(() => {
    if (mode !== "live") return;
    let alive = true;
    setState({ kind: "loading" });
    getVerdict(report.chainId, report.hook)
      .then((v) => alive && setState(v ? { kind: "ok", v } : { kind: "none" }))
      .catch((e) => alive && setState({ kind: "error", message: e instanceof Error ? e.message : String(e) }));
    return () => {
      alive = false;
    };
  }, [mode, report.chainId, report.hook, report.id]);

  const exempt = !report.flags.touchesSwaps;

  if (mode === "demo") {
    return (
      <div className="onchain" data-state="demo">
        <p>
          <strong>Not read in demo mode.</strong> With the engine running, this shows the verdict stored in
          VerdictRegistry for this hook and whether GuardedSwap would let it through.
        </p>
        {exempt && <p className="muted small">This hook can't touch swaps, so GuardedSwap doesn't need a verdict for it.</p>}
      </div>
    );
  }

  if (state.kind === "loading") return <p className="muted">Reading VerdictRegistry…</p>;
  if (state.kind === "error")
    return (
      <div className="onchain" data-state="error">
        <p>
          <strong>Couldn't read the registry.</strong> {state.message}
        </p>
      </div>
    );
  if (state.kind === "none")
    return (
      <div className="onchain" data-state="none">
        <p>
          <strong>No verdict on-chain yet.</strong>{" "}
          {exempt
            ? "This hook can't touch swaps, so GuardedSwap lets it through without one."
            : "Until a passing verdict is posted, GuardedSwap refuses any route through this hook."}
        </p>
      </div>
    );

  const v = state.v;
  const g = gradeName(v.grade);
  const probed = unixToIso(v.probedAt);
  return (
    <div className="onchain" data-state="ok">
      <div className="onchain-head">
        <GradeChip grade={g === "None" ? "None" : (g.toUpperCase() as "PASS" | "WARN" | "FAIL")} />
        <span className={`onchain-cleared ${v.cleared ? "t-pass" : "t-fail"}`}>
          {v.cleared ? "GuardedSwap lets this hook through" : "GuardedSwap refuses this hook"}
        </span>
      </div>
      <dl className="kv">
        <div>
          <dt>Code hash matches</dt>
          <dd>
            {v.codehashMatches === null ? "Unknown" : v.codehashMatches ? "Yes" : "No: the code changed since the verdict"}
          </dd>
        </div>
        {v.maxGapBps !== undefined && (
          <div>
            <dt>Worst gap</dt>
            <dd className="num">{fmtInt(v.maxGapBps)} bps</dd>
          </div>
        )}
        {probed && (
          <div>
            <dt>Probed</dt>
            <dd>{fmtDate(probed)}</dd>
          </div>
        )}
        {!isZeroHex(v.attester) && (
          <div>
            <dt>Attester</dt>
            <dd className="mono hex">{v.attester}</dd>
          </div>
        )}
        {!isZeroHex(v.reportHash) && (
          <div>
            <dt>Report hash</dt>
            <dd className="mono hex">{v.reportHash}</dd>
          </div>
        )}
        {(v.registry || report.onchain?.registry) && (
          <div>
            <dt>Registry</dt>
            <dd className="mono hex">{v.registry ?? report.onchain?.registry}</dd>
          </div>
        )}
        {(v.txHash || report.onchain?.txHash) && (
          <div>
            <dt>Posted in</dt>
            <dd className="mono hex">{v.txHash ?? report.onchain?.txHash}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

// ---------- Sharing: link, badge, hooklist block, agent calls ----------

function BadgePreview({ grade }: { grade: Report["grade"] }) {
  const color = grade === "PASS" ? "#1a6e42" : grade === "WARN" ? "#9a4c00" : "#b8231a";
  return (
    <svg className="badge-preview" width="118" height="20" viewBox="0 0 118 20" role="img" aria-label={`Spar ${grade}`}>
      <rect width="62" height="20" fill="#17150f" />
      <rect x="62" width="56" height="20" fill={color} />
      <circle cx="10" cy="10" r="5.5" fill="#e8b400" />
      <path d="M10 10V4.5A5.5 5.5 0 0 1 15.5 10Z M10 10v5.5A5.5 5.5 0 0 1 4.5 10Z" fill="#17150f" />
      <text x="20" y="14" fill="#fff" fontFamily="Verdana,sans-serif" fontSize="11">
        spar
      </text>
      <text x="90" y="14" fill="#fff" fontFamily="Verdana,sans-serif" fontSize="11" textAnchor="middle">
        {grade}
      </text>
    </svg>
  );
}

export function hooklistBlock(report: Report): string {
  const block = {
    spar: {
      chainId: report.chainId,
      grade: report.grade,
      maxGapBps: report.maxGapBps,
      failedChecks: failedCheckIds(report),
      reportHash: report.signature?.reportHash ?? null,
      reportURI: reportJsonUrl(report.chainId, report.hook),
      probedAt: report.probedAt,
    },
  };
  return JSON.stringify(block, null, 2);
}

export function ShareTools({ report, mode }: { report: Report; mode: Mode }) {
  const page = reportPageUrl(report.chainId, report.hook);
  const badge = badgeUrl(report.chainId, report.hook);
  const md = `[![Spar verdict](${badge})](${page})`;
  return (
    <div className="share">
      <div className="share-link">
        <label className="label" htmlFor="share-url">
          Link to this report
        </label>
        <div className="share-link-row">
          <input id="share-url" type="text" readOnly value={page} className="mono-input" onFocus={(e) => e.target.select()} />
          <CopyButton text={page} label="Copy link" />
        </div>
      </div>
      <CopyBlock
        title="Badge"
        description={
          <>
            <span className="badge-row">
              <BadgePreview grade={report.grade} />
              <span>
                Markdown for a README. The engine serves the image and updates it after each probe
                {mode === "demo" ? "; it loads once the engine is running" : ""}.
              </span>
            </span>
          </>
        }
        code={md}
        lang="markdown"
      />
    </div>
  );
}

export function HooklistTools({ report }: { report: Report }) {
  return (
    <CopyBlock
      title="Behaviour block for Uniswap/hooklist"
      description="Paste into the hook's hooklist entry so reviewers and routers can see how it behaves, not just what its source says."
      code={hooklistBlock(report)}
      lang="json"
    />
  );
}

export function AgentTools({ report }: { report: Report }) {
  const hook = report.hook.toLowerCase();
  const curl = [
    `# Probe (returns a job id; re-probing within 10 minutes returns the cached job)`,
    `curl -s -X POST ${ENGINE_URL}/v1/probe \\`,
    `  -H 'content-type: application/json' \\`,
    `  -d '{"chainId":${report.chainId},"hook":"${hook}"}'`,
    ``,
    `# Latest report`,
    `curl -s ${ENGINE_URL}/v1/reports/${report.chainId}/${hook}`,
  ];
  if (report.pool) {
    const p = report.pool;
    const key = JSON.stringify({
      chainId: report.chainId,
      hops: [
        {
          poolKey: { currency0: p.currency0, currency1: p.currency1, fee: p.fee, tickSpacing: p.tickSpacing, hooks: p.hooks },
          zeroForOne: true,
        },
      ],
    });
    curl.push(``, `# Would GuardedSwap refuse this pool?`, `curl -s -X POST ${ENGINE_URL}/v1/preflight \\`, `  -H 'content-type: application/json' \\`, `  -d '${key}'`);
  }
  const mcp = JSON.stringify(
    {
      tool: "spar_check_hook",
      arguments: { chainId: report.chainId, hook, ...(report.pool ? { poolId: report.pool.poolId } : {}) },
    },
    null,
    2,
  );
  return (
    <div className="agent-tools">
      <CopyBlock title="HTTP" description="The engine API. JSON in, JSON out." code={curl.join("\n")} lang="sh" />
      <CopyBlock
        title="MCP tool call"
        description={
          <>
            From an agent with the Spar MCP server installed. Before a swap, call <code>spar_preflight_route</code> with
            every hop instead.
          </>
        }
        code={mcp}
        lang="json"
      />
    </div>
  );
}

export function ReportFacts({ report }: { report: Report }) {
  const p = report.pool;
  return (
    <dl className="facts">
      <div>
        <dt>Chain</dt>
        <dd>
          {report.chainName} <span className="num muted">({report.chainId})</span>
        </dd>
      </div>
      <div>
        <dt>Pool</dt>
        <dd>
          {p ? (
            <>
              {p.symbol0 ?? shortHex(p.currency0)}/{p.symbol1 ?? shortHex(p.currency1)}{" "}
              <span className="muted">{p.fee === 0x800000 ? "dynamic fee" : `${(p.fee / 10000).toFixed(2)}%`}</span>
            </>
          ) : (
            "No pool"
          )}
          {report.otherPools ? <span className="muted"> and {report.otherPools} more</span> : null}
        </dd>
      </div>
      <div>
        <dt>Fork block</dt>
        <dd className="num">{fmtInt(report.forkBlock)}</dd>
      </div>
      <div>
        <dt>Probed</dt>
        <dd>{fmtDate(report.probedAt)}</dd>
      </div>
      <div>
        <dt>Code hash</dt>
        <dd className="num" title={report.codehash}>
          {shortHex(report.codehash, 10, 6)}
        </dd>
      </div>
      <div>
        <dt>Engine</dt>
        <dd className="num">
          {report.engine.version} <span className="muted">({report.engine.mode})</span>
        </dd>
      </div>
    </dl>
  );
}
