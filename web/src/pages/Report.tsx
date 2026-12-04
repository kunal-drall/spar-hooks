import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import type { ProbeStep, Report, Run } from "../../../specs/report";
import { getReport, startProbe } from "../api";
import { CrashTest } from "../components/CrashTest";
import { CopyButton, Panel } from "../components/bits";
import {
  AgentTools,
  ChecksList,
  CriteriaList,
  HooklistTools,
  OnchainStatus,
  ProbeProgress,
  ReportFacts,
  RunsTable,
  ShareTools,
  TrapCallout,
  VerdictCard,
} from "../components/ReportParts";
import { DemoBanner } from "../components/Shell";
import { DEMO_HOOKS } from "../demo";
import { useEngine } from "../engine";
import { STEP_ORDER, chainInfo, initialSteps, isAddress, isPoolId, outToken, quoteAndTrade, shortHex } from "../format";

type Phase = "waiting" | "loading" | "probing" | "done" | "error";

export default function ReportRoute() {
  const { chainId = "", address = "" } = useParams();
  // Remount per hook so state never leaks between reports.
  return <ReportView key={`${chainId}:${address.toLowerCase()}`} chainParam={chainId} address={address} />;
}

function mergeStep(steps: ProbeStep[], s: ProbeStep): ProbeStep[] {
  const i = steps.findIndex((x) => x.id === s.id);
  if (i === -1) {
    const next = [...steps, s];
    return next.sort((a, b) => STEP_ORDER.indexOf(a.id) - STEP_ORDER.indexOf(b.id));
  }
  const next = steps.slice();
  next[i] = { ...steps[i], ...s, label: s.label || steps[i].label };
  return next;
}

function ReportView({ chainParam, address }: { chainParam: string; address: string }) {
  const { state: engine } = useEngine();
  const [params] = useSearchParams();
  const runParam = useRef(params.get("run") === "1");
  const poolParam = params.get("pool") ?? undefined;

  const chainId = Number(chainParam);
  const valid = Number.isInteger(chainId) && chainId > 0 && isAddress(address);
  const hook = address.toLowerCase();

  const [phase, setPhase] = useState<Phase>("waiting");
  const [steps, setSteps] = useState<ProbeStep[]>(initialSteps);
  const [runs, setRuns] = useState<Run[]>([]);
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fromCache, setFromCache] = useState(false);
  const [runToken, setRunToken] = useState(0);
  const [startedAt, setStartedAt] = useState(0);
  const [now, setNow] = useState(0);

  const mode = engine?.mode;

  useEffect(() => {
    if (!valid || !mode) return;
    let cancel: (() => void) | null = null;
    let alive = true;

    const run = () => {
      setPhase("probing");
      setSteps(initialSteps());
      setRuns([]);
      setReport(null);
      setError(null);
      setFromCache(false);
      setStartedAt(Date.now());
      setNow(Date.now());
      cancel = startProbe(mode, { chainId, hook, poolId: poolParam && isPoolId(poolParam) ? poolParam : undefined }, {
        onStep: (s) => alive && setSteps((prev) => mergeStep(prev, s)),
        onRun: (r) =>
          alive &&
          setRuns((prev) => {
            const i = prev.findIndex((x) => x.name === r.name);
            if (i === -1) return [...prev, r];
            const next = prev.slice();
            next[i] = r;
            return next;
          }),
        onDone: (rep) => {
          if (!alive) return;
          setReport(rep);
          setRuns(rep.runs);
          setSteps((prev) => prev.map((s) => (s.status === "running" || s.status === "pending" ? { ...s, status: "done" } : s)));
          setPhase("done");
        },
        onError: (m) => {
          if (!alive) return;
          setError(m);
          setSteps((prev) => prev.map((s) => (s.status === "running" ? { ...s, status: "error" } : s)));
          setPhase("error");
        },
      });
    };

    if (runParam.current || runToken > 0) {
      run();
    } else {
      setPhase("loading");
      getReport(mode, chainId, hook)
        .then((r) => {
          if (!alive) return;
          if (r) {
            setReport(r);
            setRuns(r.runs);
            setSteps(initialSteps().map((s) => ({ ...s, status: "done" })));
            setFromCache(true);
            setPhase("done");
          } else {
            run();
          }
        })
        .catch((e) => {
          if (!alive) return;
          setError(e instanceof Error ? e.message : String(e));
          setPhase("error");
        });
    }

    return () => {
      alive = false;
      cancel?.();
    };
  }, [valid, mode, chainId, hook, poolParam, runToken]);

  // Elapsed timer while probing.
  useEffect(() => {
    if (phase !== "probing") return;
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(t);
  }, [phase]);

  // Move focus to the verdict when a probe finishes, so screen readers hear the result.
  const verdictRef = useRef<HTMLHeadingElement>(null);
  const prevPhase = useRef<Phase>(phase);
  useEffect(() => {
    if (prevPhase.current === "probing" && phase === "done") verdictRef.current?.focus({ preventScroll: true });
    prevPhase.current = phase;
  }, [phase]);

  const rerun = useCallback(() => setRunToken((n) => n + 1), []);

  useEffect(() => {
    document.title = report ? `${report.grade}: hook ${shortHex(report.hook)} | Spar` : `Hook ${shortHex(hook)} | Spar`;
  }, [report, hook]);

  if (!valid) {
    return (
      <div className="wrap section">
        <div className="prose">
          <h1>That isn't a hook address</h1>
          <p>
            A report address looks like <code>/hook/8453/0x…</code>: a chain id, then a 20-byte hook address.{" "}
            <Link to="/">Check a hook</Link> from the start page.
          </p>
        </div>
      </div>
    );
  }

  const chain = chainInfo(chainId);
  const isDemoHook = DEMO_HOOKS.some((d) => d.chainId === chainId && d.hook.toLowerCase() === hook);
  const { quote, trade } = report ? quoteAndTrade(report) : { quote: undefined, trade: undefined };
  const out = report ? outToken(report, quote) : { symbol: "", decimals: 18 };
  const elapsed = startedAt ? Math.max(0, now - startedAt) : 0;
  const startedSteps = steps.filter((s) => s.status !== "pending").length;

  return (
    <div className="report-page">
      <div className="wrap report-top">
        <DemoBanner />
        <div className="report-head">
          <div className="report-title">
            <p className="report-kicker">
              <Link to="/reports">Reports</Link> <span aria-hidden="true">/</span> {chain.short}
            </p>
            <h1>
              Hook <span className="report-hook-short">{shortHex(hook, 6, 4)}</span>
            </h1>
            <div className="report-addr">
              <code className="hex">{hook}</code>
              <CopyButton text={hook} label="Copy address" />
            </div>
          </div>
          <div className="report-actions">
            {(phase === "done" || phase === "error") && (
              <button type="button" className="btn btn-ghost" onClick={rerun}>
                {phase === "error" ? "Try again" : "Run a new probe"}
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="wrap report-body">
        {(phase === "waiting" || phase === "loading") && (
          <p className="muted" role="status">
            {phase === "waiting" ? "Connecting to the engine…" : "Looking for an existing report…"}
          </p>
        )}

        {(phase === "probing" || (phase === "error" && startedSteps > 0)) && (
          <ProbeProgress steps={steps} runs={runs} elapsedMs={elapsed} report={null} />
        )}

        {phase === "error" && (
          <div className="report-error" role="alert">
            <h2>The probe didn't finish</h2>
            <p>{error}</p>
            {mode === "demo" && !isDemoHook && (
              <ul className="report-error-links">
                {DEMO_HOOKS.map((d) => (
                  <li key={d.key}>
                    <Link to={`/hook/${d.chainId}/${d.hook}?run=1`}>Try the {d.label.toLowerCase()} sample</Link>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {phase === "done" && report && (
          <>
            {fromCache ? (
              <p className="report-cached small muted">
                Showing the latest report, from {new Date(report.probedAt).toLocaleString()}. Run a new probe to test
                the hook at the current block.
              </p>
            ) : (
              <details className="progress-done">
                <summary>
                  Probe finished in <span className="num">{(report.durationMs / 1000).toFixed(1)} s</span> at block{" "}
                  <span className="num">{report.forkBlock.toLocaleString("en-US")}</span>. Show the step log.
                </summary>
                <ProbeProgress steps={steps} runs={runs} elapsedMs={report.durationMs} report={report} />
              </details>
            )}

            <section className="verdict-section" aria-labelledby="verdict-h">
              <h2 id="verdict-h" className="visually-hidden" tabIndex={-1} ref={verdictRef}>
                Verdict: {report.grade}
              </h2>
              <div className="verdict-grid">
                <VerdictCard report={report} />
                <div className="verdict-crash">
                  <CrashTest
                    quoteOut={quote?.amountOut ?? null}
                    tradeOut={trade ? trade.amountOut : null}
                    gapBps={trade?.gapBps}
                    symbol={out.symbol}
                    decimals={out.decimals}
                    animate={!fromCache}
                    size="md"
                    caption={<span className="crash-caption-title">Quote vs real trade, same block</span>}
                  />
                  <TrapCallout report={report} />
                </div>
              </div>
              <ReportFacts report={report} />
            </section>

            <Panel title="Every run" id="runs" aside="Same pool, same block, same amount in. One thing changes per run.">
              <RunsTable report={report} />
            </Panel>

            <div className="two-col">
              <Panel title="Checks" id="checks">
                <ChecksList report={report} />
              </Panel>
              <Panel title="Uniswap routing criteria" id="criteria" aside="As far as Spar can test them">
                <CriteriaList report={report} />
              </Panel>
            </div>

            <div className="two-col">
              <Panel title="On-chain verdict" id="onchain">
                <OnchainStatus mode={mode ?? "demo"} report={report} />
              </Panel>
              <Panel title="Share" id="share">
                <ShareTools report={report} mode={mode ?? "demo"} />
              </Panel>
            </div>

            <div className="two-col">
              <Panel title="For the hook's developer" id="dev">
                <HooklistTools report={report} />
              </Panel>
              <Panel title="For agents" id="agents">
                <AgentTools report={report} />
              </Panel>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
