import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { getStats, type Stats } from "../api";
import { CheckForm } from "../components/CheckForm";
import { CrashTest } from "../components/CrashTest";
import { LIAR_REPORT } from "../demo";
import { useEngine } from "../engine";
import { liarSample } from "../samples";
import { chainInfo, fmtAmount, fmtDate, fmtInt, inToken, outToken, quoteAndTrade, shortHex } from "../format";

function HeroCrash() {
  const r = LIAR_REPORT;
  const { state } = useEngine();
  const target = liarSample(state?.mode);
  const { quote, trade } = quoteAndTrade(r);
  const out = outToken(r, quote);
  const inn = inToken(r, quote);
  return (
    <div className="hero-crash">
      <CrashTest
        quoteOut={quote?.amountOut ?? null}
        tradeOut={trade?.amountOut ?? null}
        gapBps={trade?.gapBps}
        symbol={out.symbol}
        decimals={out.decimals}
        animate
        caption={
          <>
            <span className="crash-caption-title">
              {fmtAmount(quote?.amountIn, inn.decimals)} {inn.symbol} into {out.symbol}, same pool, same block
            </span>
          </>
        }
      />
      <p className="hero-crash-note">
        Sample result: our bait hook <code>{shortHex(r.hook)}</code> on a local fork. The quote prices a
        0.30% fee; the real trade pays 18%. The repo's differential test catches the same hook.{" "}
        <Link to={`/hook/${target.chainId}/${target.hook}?run=1`}>Watch the full probe</Link>
      </p>
    </div>
  );
}

function LiveStats() {
  const { state } = useEngine();
  const [stats, setStats] = useState<Stats | null>(null);

  useEffect(() => {
    if (!state) {
      setStats(null);
      return;
    }
    let alive = true;
    getStats(state.mode).then((s) => alive && setStats(s));
    return () => {
      alive = false;
    };
  }, [state]);

  if (!stats) return null;
  const total = stats.chains.reduce(
    (a, c) => ({ probed: a.probed + c.hooksProbed, fail: a.fail + c.fail, warn: a.warn + c.warn }),
    { probed: 0, fail: 0, warn: 0 },
  );

  return (
    <section className="section stats" aria-labelledby="stats-h">
      <div className="wrap">
        <div className="section-head">
          <h2 id="stats-h">Real hooks, tested read-only</h2>
          <p>
            {fmtInt(total.probed)} live hooks probed on local forks of public chains. We publish totals only
            and don't name individual hooks.
          </p>
        </div>
        <div className="stats-table-wrap">
          <table className="stats-table">
            <caption className="visually-hidden">Aggregate results per chain</caption>
            <thead>
              <tr>
                <th scope="col">Chain</th>
                <th scope="col" className="r">Hooks probed</th>
                <th scope="col">Results</th>
                <th scope="col" className="r">Median gap</th>
                <th scope="col" className="r">Worst gap</th>
              </tr>
            </thead>
            <tbody>
              {stats.chains.map((c) => {
                const n = Math.max(1, c.pass + c.warn + c.fail);
                return (
                  <tr key={c.chainId}>
                    <th scope="row">{chainInfo(c.chainId).short}</th>
                    <td className="r num">{fmtInt(c.hooksProbed)}</td>
                    <td>
                      <div className="mix" aria-hidden="true">
                        <span data-grade="PASS" style={{ flexGrow: c.pass / n }} />
                        <span data-grade="WARN" style={{ flexGrow: c.warn / n }} />
                        <span data-grade="FAIL" style={{ flexGrow: c.fail / n }} />
                      </div>
                      <span className="mix-legend num">
                        {fmtInt(c.pass)} pass, {fmtInt(c.warn)} warn, {fmtInt(c.fail)} fail
                      </span>
                    </td>
                    <td className="r num">{c.medianGapBps === null ? "n/a" : `${fmtInt(c.medianGapBps)} bps`}</td>
                    <td className="r num">{c.worstGapBps === null ? "n/a" : `${fmtInt(c.worstGapBps)} bps`}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="small muted stats-updated">
          {stats.snapshot ? `Recorded by the engine on ${fmtDate(stats.updatedAt)}` : `Updated ${fmtDate(stats.updatedAt)}`}
        </p>
      </div>
    </section>
  );
}

const STEPS = [
  {
    title: "Fork",
    body: "Fork the chain at the latest block and pick the hook's most liquid pool. Nothing touches the real chain.",
  },
  {
    title: "Quote",
    body: "Quote a swap through the chain's own V4Quoter, the way routers do: gas price 0, the quoter as the caller.",
  },
  {
    title: "Trade, then vary",
    body: "Run the same swap for real, then repeat it changing one thing a hook could use to spot a quote: gas price, caller, tx.origin, coinbase, gas limit. Then buy and sell back, and add and remove liquidity.",
  },
  {
    title: "Verdict on-chain",
    body: "Grade the result, sign the report and post the verdict to VerdictRegistry, tied to the hook's code hash.",
  },
];

export default function Landing() {
  const focusCheck = () => {
    const el = document.querySelector<HTMLInputElement>("#check input.mono-input");
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
    el?.focus({ preventScroll: true });
  };

  return (
    <>
      <section className="hero" aria-labelledby="hero-h">
        <div className="wrap hero-grid">
          <div className="hero-copy">
            <h1 id="hero-h">Some Uniswap v4 hooks quote one price and charge another. Spar catches them.</h1>
            <p className="lede">
              Spar runs the same swap twice on a fork: once as a quote, once as a real trade. If the hook
              charges more than it quoted, you see the gap in basis points, and the verdict goes on-chain where
              routers and agents can check it.
            </p>
          </div>
          <HeroCrash />
          <div className="hero-check">
            <CheckForm id="check" />
          </div>
        </div>
      </section>

      <LiveStats />

      <section className="section" aria-labelledby="doors-h">
        <div className="wrap">
          <div className="section-head">
            <h2 id="doors-h">Who checks hooks with Spar</h2>
            <p>
              Nobody visits a checker before every swap. The check has to sit where trades are built: in the
              agent, in the router, and in the hook's own release process.
            </p>
          </div>
          <div className="doors">
            <article className="door">
              <h3>AI trading agents</h3>
              <p>
                An agent sets its minimum output from the quote. A lying hook takes its cut inside that
                allowance, and no human is watching. The <code>hook-vetting</code> skill checks every hop before
                the agent signs, and GuardedSwap refuses unverified hooks on-chain.
              </p>
              <Link className="door-link" to="/agents">
                Set up an agent
              </Link>
            </article>
            <article className="door">
              <h3>Hook developers</h3>
              <p>
                Uniswap's router skips hooks that touch swaps until they're reviewed by hand, and classifiers
                flag honest hooks with the bad ones. Get a public report, a badge and a behaviour block for your
                hooklist entry.
              </p>
              <Link className="door-link" to="/developers">
                Get a verdict for your hook
              </Link>
            </article>
            <article className="door">
              <h3>Liquidity providers</h3>
              <p>
                A hook can block withdrawals. Before you deposit into a hooked pool, Spar adds a small position
                on a fork and removes it again, and tells you what came back.
              </p>
              <button type="button" className="door-link door-btn" onClick={focusCheck}>
                Check a pool
              </button>
            </article>
          </div>
        </div>
      </section>

      <section className="section" aria-labelledby="how-h">
        <div className="wrap">
          <div className="section-head">
            <h2 id="how-h">How a probe works</h2>
            <p>
              On an honest hook, a quote and a trade on the same state return exactly the same amount. Any gap is
              the hook treating the two differently. A probe takes under a minute.
            </p>
          </div>
          <ol className="track">
            {STEPS.map((s, i) => (
              <li key={s.title} className="track-step">
                <span className="track-n num" aria-hidden="true">
                  {i + 1}
                </span>
                <h3>{s.title}</h3>
                <p>{s.body}</p>
              </li>
            ))}
          </ol>
          <div className="refusal">
            <div className="refusal-copy">
              <h3>Then, at swap time, GuardedSwap refuses</h3>
              <p>
                GuardedSwap is a v4 router that reads the registry for every hop. No passing verdict, or code that
                changed since the verdict, and the swap reverts before any token moves. Hooks that can't touch
                swaps pass straight through, the same rule Uniswap's router uses.
              </p>
            </div>
            <pre className="refusal-trace" aria-label="Example revert from GuardedSwap">
              <code>
                <span className="t-dim">GuardedSwap.swapExactIn(path, ETH, 0.001e18, …)</span>
                {"\n"}
                <span className="t-dim">  hop 0  hook {shortHex(LIAR_REPORT.hook)}  grade FAIL</span>
                {"\n"}
                <span className="t-err">  revert HookNotCleared(0, {shortHex(LIAR_REPORT.hook)}, Fail)</span>
              </code>
            </pre>
          </div>
        </div>
      </section>
    </>
  );
}
