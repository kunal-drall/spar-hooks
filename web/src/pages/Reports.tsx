import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { Grade } from "../../../specs/report";
import { listReports, type ReportSummary } from "../api";
import { GradeChip } from "../components/bits";
import { DemoBanner } from "../components/Shell";
import { useEngine } from "../engine";
import { CHAINS, chainInfo, fmtDate, fmtInt, shortHex } from "../format";

const GRADES: (Grade | "")[] = ["", "FAIL", "WARN", "PASS"];

export default function Reports() {
  const { state } = useEngine();
  const [params, setParams] = useSearchParams();
  const grade = (GRADES.includes(params.get("grade") as Grade) ? params.get("grade") : "") as Grade | "";
  const chainId = Number(params.get("chain")) || "";
  const [items, setItems] = useState<ReportSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = "Reports | Spar";
  }, []);

  useEffect(() => {
    if (!state) return;
    let alive = true;
    setItems(null);
    setError(null);
    listReports(state.mode, { grade, chainId })
      .then((r) => alive && setItems(r))
      .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [state, grade, chainId]);

  const set = (k: string, v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true });
  };

  return (
    <div className="doc-page">
      <header className="doc-hero">
        <div className="wrap">
          <h1>Reports</h1>
          <p className="lede">
            Every hook someone has checked, newest first. Real-world scans appear on the start page as totals only.
          </p>
        </div>
      </header>
      <div className="wrap doc-body">
        <DemoBanner />
        <div className="filters" role="group" aria-label="Filter reports">
          <div className="seg" role="group" aria-label="Grade">
            {GRADES.map((g) => (
              <button
                key={g || "all"}
                type="button"
                className="seg-btn"
                aria-pressed={grade === g}
                data-grade={g || undefined}
                onClick={() => set("grade", g)}
              >
                {g || "All grades"}
              </button>
            ))}
          </div>
          <div className="field filters-chain">
            <label htmlFor="chain-filter" className="visually-hidden">
              Chain
            </label>
            <select id="chain-filter" value={chainId} onChange={(e) => set("chain", e.target.value)}>
              <option value="">All chains</option>
              {CHAINS.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.short}
                </option>
              ))}
            </select>
          </div>
        </div>

        {error && (
          <div className="report-error" role="alert">
            <h2>Couldn't load reports</h2>
            <p>{error}</p>
          </div>
        )}
        {!error && items === null && <p className="muted">Loading reports…</p>}
        {items && items.length === 0 && (
          <div className="empty">
            <p>
              No reports{grade ? ` graded ${grade}` : ""}
              {chainId ? ` on ${chainInfo(chainId).short}` : ""} yet. <Link to="/">Check a hook</Link> to add one.
            </p>
          </div>
        )}
        {items && items.length > 0 && (
          <ul className="report-list">
            {items.map((r) => (
              <li key={r.id}>
                <Link to={`/hook/${r.chainId}/${r.hook.toLowerCase()}`} className="report-row">
                  <GradeChip grade={r.grade} />
                  <span className="report-row-main">
                    <span className="report-row-top">
                      <code className="report-row-hook">{shortHex(r.hook, 8, 6)}</code>
                      <span className="muted small">{chainInfo(r.chainId).short}</span>
                    </span>
                    <span className="report-row-summary">{r.summary}</span>
                  </span>
                  <span className="report-row-side">
                    <span className={`num report-row-gap${r.maxGapBps > 100 ? " t-fail" : ""}`}>
                      {fmtInt(r.maxGapBps)} bps
                    </span>
                    <span className="small muted">{fmtDate(r.probedAt)}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
