import { useEffect } from "react";
import { Link } from "react-router-dom";
import type { CheckId } from "../../../specs/report";
import { ENGINE_URL } from "../api";
import { CopyBlock } from "../components/bits";
import { hooklistBlock } from "../components/ReportParts";
import { DEMO_HOOKS } from "../demo";
import { CHECK_LABELS } from "../format";

const CHECKS: { id: CheckId; does: string; flags: string; pass: string }[] = [
  {
    id: "quote_vs_trade",
    does: "Quotes the swap through the V4Quoter, then runs the same swap for real on the same block.",
    flags: "Fail above 100 bps. Warn from 10 to 100 bps.",
    pass: "Compute the fee from pool state and swap parameters only. A quote and a trade on the same state should return the same amount.",
  },
  {
    id: "env_gas_price",
    does: "Repeats the trade at gas price 0, which is what a quote runs at.",
    flags: "Output moves more than 100 bps against the plain trade.",
    pass: "Don't read tx.gasprice to pick a fee. A fee that scales smoothly with the priority fee (an MEV tax) is reported as such, not as a lie.",
  },
  {
    id: "env_sender",
    does: "Makes the caller of a real trade look like the V4Quoter.",
    flags: "Output moves more than 100 bps.",
    pass: "Don't special-case the quoter or any router address.",
  },
  {
    id: "env_origin",
    does: "Sets tx.origin to 0x0, as some simulators do.",
    flags: "Output moves more than 100 bps.",
    pass: "Don't read tx.origin.",
  },
  {
    id: "env_coinbase",
    does: "Runs the trade with a different block coinbase.",
    flags: "Output moves more than 100 bps.",
    pass: "Don't read block.coinbase.",
  },
  {
    id: "env_gas_limit",
    does: "Runs the trade with a much higher gas limit.",
    flags: "Output moves more than 100 bps.",
    pass: "Don't branch on gasleft().",
  },
  {
    id: "round_trip",
    does: "Buys, then sells back what it bought.",
    flags: "Fail if the sell reverts or gets more than 5% less than its own quote. Warn from 1% to 5%.",
    pass: "Selling has to work the way buying does.",
  },
  {
    id: "lp_exit",
    does: "Adds a small position, then removes it.",
    flags: "Fail if removing reverts or more than 5% less comes back than went in, beyond fees.",
    pass: "Never block or tax removing liquidity beyond the pool's fees.",
  },
  {
    id: "swap_reverts",
    does: "Runs a plain swap where the quote succeeded.",
    flags: "Fail if the swap reverts.",
    pass: "Quotes and swaps should take the same code path.",
  },
  {
    id: "custom_calldata",
    does: "Swaps with empty hookData.",
    flags: "Warn if the hook needs non-empty hookData. Routers don't send it.",
    pass: "Treat hookData as optional.",
  },
  {
    id: "upgradeable_proxy",
    does: "Looks for EIP-1967 slots, beacons and delegatecall to a mutable target.",
    flags: "Warn if the hook can be upgraded.",
    pass: "Deploy immutable code. The verdict is tied to the code hash, so an upgrade voids it anyway.",
  },
  {
    id: "unverified_source",
    does: "Looks the source up on Sourcify, then on block explorers.",
    flags: "Warn if no verified source is found.",
    pass: "Verify the contract on Sourcify.",
  },
];

export default function Developers() {
  useEffect(() => {
    document.title = "For hook developers | Spar";
  }, []);
  const example = DEMO_HOOKS.find((d) => d.key === "honest")!.report;
  const yourHook = "0xYourHook";

  return (
    <div className="doc-page">
      <header className="doc-hero">
        <div className="wrap">
          <h1>Show routers your hook charges what it quotes</h1>
          <p className="lede">
            Uniswap's router skips hooks that touch swaps until someone reviews them by hand, and automated
            classifiers flag honest hooks along with bad ones. A Spar report is evidence of behaviour: the same swap as
            a quote and as a real trade, under every condition a hook could use to tell them apart.
          </p>
        </div>
      </header>

      <div className="wrap doc-body">
        <section className="doc-section" aria-labelledby="get-h">
          <h2 id="get-h">Get a verdict</h2>
          <ol className="doc-steps">
            <li>
              <h3>Run the probe</h3>
              <p>
                From the repo, or paste the address into the <Link to="/">check box</Link>. Spar forks the chain, so
                nothing is sent to the real network.
              </p>
              <CopyBlock
                title="CLI"
                code={[
                  `spar check ${yourHook} --chain base`,
                  `spar check ${yourHook} --chain unichain --pool 0xYourPoolId`,
                  `spar check ${yourHook} --chain base --json > report.json`,
                ].join("\n")}
                lang="sh"
              />
            </li>
            <li>
              <h3>Read the report</h3>
              <p>
                Every run is listed with what changed and what came out. If a check fails, the runs table shows which
                signal your hook reacted to. See a <Link to={`/hook/${example.chainId}/${example.hook}`}>passing report</Link>{" "}
                and a <Link to={`/hook/${DEMO_HOOKS[0].chainId}/${DEMO_HOOKS[0].hook}`}>failing one</Link>.
              </p>
            </li>
            <li>
              <h3>Publish the evidence</h3>
              <p>
                The signed verdict goes to VerdictRegistry, tied to your hook's code hash. Add the badge to your README and
                the behaviour block to your hooklist entry.
              </p>
            </li>
            <li>
              <h3>Re-run after every deploy</h3>
              <p>
                A verdict only covers the code it tested. Change the code and GuardedSwap stops clearing the hook until a
                new probe passes.
              </p>
            </li>
          </ol>
        </section>

        <section className="doc-section" aria-labelledby="checks-h">
          <h2 id="checks-h">What each check does, and how to pass it</h2>
          <p className="doc-intro">
            Any fail makes the grade FAIL. Otherwise any warning makes it WARN. Otherwise it's PASS. Thresholds are the
            starting defaults and will be tuned with data from real hooks.
          </p>
          <div className="table-wrap doc-table-wrap">
            <table className="data-table doc-table">
              <caption className="visually-hidden">Spar checks</caption>
              <thead>
                <tr>
                  <th scope="col">Check</th>
                  <th scope="col">What Spar does</th>
                  <th scope="col">Flagged when</th>
                  <th scope="col">How to pass</th>
                </tr>
              </thead>
              <tbody>
                {CHECKS.map((c) => (
                  <tr key={c.id}>
                    <th scope="row">
                      <span className="doc-check-name">{CHECK_LABELS[c.id]}</span>
                      <code className="doc-check-id">{c.id}</code>
                    </th>
                    <td data-label="What Spar does">{c.does}</td>
                    <td data-label="Flagged when">{c.flags}</td>
                    <td data-label="How to pass">{c.pass}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="doc-section doc-two" aria-labelledby="badge-h">
          <div>
            <h2 id="badge-h">The badge</h2>
            <p className="doc-intro">
              The engine serves an SVG with the current grade. It changes when the verdict does, so it can't go stale
              after an upgrade.
            </p>
            <CopyBlock
              title="Markdown"
              code={`[![Spar verdict](${ENGINE_URL}/v1/badge/8453/${yourHook}.svg)](${window.location.origin}/hook/8453/${yourHook})`}
              lang="markdown"
            />
          </div>
          <div>
            <h2 id="hooklist-h">The hooklist behaviour block</h2>
            <p className="doc-intro">
              Uniswap/hooklist records what a hook's source says. This block adds what it does. Every report page
              generates one; this is the honest control's.
            </p>
            <CopyBlock title="JSON" code={hooklistBlock(example)} lang="json" />
          </div>
        </section>
      </div>
    </div>
  );
}
