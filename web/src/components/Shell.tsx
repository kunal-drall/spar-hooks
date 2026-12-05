import { useEffect, useState, type ReactNode } from "react";
import { Link, NavLink } from "react-router-dom";
import { ENGINE_URL } from "../api";
import { useEngine } from "../engine";

/** The crash-test calibration target: a ring with two yellow quarters. */
export function TargetMark({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} className={className} aria-hidden="true">
      <circle cx="16" cy="16" r="15" fill="#17150f" />
      <path d="M16 16V3a13 13 0 0 1 13 13Z" fill="#e8b400" />
      <path d="M16 16v13A13 13 0 0 1 3 16Z" fill="#e8b400" />
      <circle cx="16" cy="16" r="13" fill="none" stroke="#e8b400" strokeWidth="1.5" />
    </svg>
  );
}

function ThemeToggle() {
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    const set = document.documentElement.dataset.theme;
    if (set === "light" || set === "dark") return set;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const next = theme === "dark" ? "light" : "dark";
  return (
    <button
      type="button"
      className="icon-btn"
      aria-label={`Switch to ${next} theme`}
      title={`Switch to ${next} theme`}
      onClick={() => {
        setTheme(next);
        try {
          localStorage.setItem("spar.theme", next);
        } catch {
          /* storage blocked */
        }
      }}
    >
      {theme === "dark" ? (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <circle cx="12" cy="12" r="4.5" />
          <path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z" />
        </svg>
      )}
    </button>
  );
}

function EngineChip() {
  const { state } = useEngine();
  if (!state)
    return (
      <span className="engine-chip" data-mode="checking" role="status">
        <span className="dot" aria-hidden="true" />
        Checking engine
      </span>
    );
  if (state.mode === "live")
    return (
      <span className="engine-chip" data-mode="live" title={`Engine at ${ENGINE_URL}`} role="status">
        <span className="dot" aria-hidden="true" />
        Engine live{state.version ? ` ${state.version}` : ""}
      </span>
    );
  return (
    <span
      className="engine-chip"
      data-mode="demo"
      role="status"
      title={
        state.reason === "hosted"
          ? "Hosted demo: sample reports from the repo"
          : state.reason === "forced"
            ? "Demo mode is on (?demo=1)"
            : `No engine at ${ENGINE_URL}`
      }
    >
      <span className="dot" aria-hidden="true" />
      Demo data
    </span>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="site-header">
        <div className="wrap">
          <Link to="/" className="brand" aria-label="Spar home">
            <TargetMark />
            Spar
          </Link>
          <nav className="nav" aria-label="Main">
            <NavLink to="/reports">Reports</NavLink>
            <NavLink to="/developers">Developers</NavLink>
            <NavLink to="/agents">Agents</NavLink>
          </nav>
          <div className="header-tools">
            <EngineChip />
            <ThemeToggle />
          </div>
        </div>
      </header>
      <main id="main" className="page" tabIndex={-1}>
        {children}
      </main>
      <footer className="site-footer">
        <div className="wrap">
          <div>
            <p>
              Spar tests Uniswap v4 hooks on a local fork. Probes of real hooks are read-only, and
              results from real-world scans are published only as totals.
            </p>
            <p>Built for ETHGlobal Agentic Markets, December 2026.</p>
          </div>
          <nav aria-label="Footer">
            <Link to="/developers">For hook developers</Link>
            <Link to="/agents">For agents</Link>
            <a href="https://github.com/kunal-drall/spar-hooks">Source</a>
          </nav>
        </div>
      </footer>
    </>
  );
}

/** Shown wherever data could be mistaken for a live result. */
export function DemoBanner() {
  const { state, retry, setDemo } = useEngine();
  if (!state || state.mode !== "demo") return null;
  return (
    <div className="demo-banner" role="note">
      <div className="demo-banner-stripe" aria-hidden="true" />
      <div className="demo-banner-body">
        <strong>{state.reason === "hosted" ? "Hosted demo." : "Demo data."}</strong>{" "}
        {state.reason === "hosted" ? (
          <>
            These are reports the Spar engine recorded on a local fork; this page doesn&apos;t run probes. To probe a
            hook yourself, run the engine from the{" "}
            <a href="https://github.com/kunal-drall/spar-hooks#run-it">README</a>.
          </>
        ) : state.reason === "forced" ? (
          <>You turned demo mode on. Results replay sample reports from the repo, not a live probe.</>
        ) : (
          <>
            No engine answered at <code>{ENGINE_URL}</code>, so results replay sample reports from the
            repo, not a live probe.
          </>
        )}
      </div>
      <div className="demo-banner-actions">
        {state.reason === "hosted" ? (
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setDemo(false)}>
            Use my local engine
          </button>
        ) : state.reason === "forced" ? (
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setDemo(false)}>
            Use the live engine
          </button>
        ) : (
          <button type="button" className="btn btn-sm btn-ghost" onClick={retry}>
            Check again
          </button>
        )}
      </div>
    </div>
  );
}
