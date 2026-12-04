import { useEffect } from "react";
import { Link } from "react-router-dom";
import { ENGINE_URL } from "../api";
import { CopyBlock } from "../components/bits";
import { LIAR_REPORT } from "../demo";

const TOOLS = [
  {
    name: "spar_preflight_route",
    body: "Call before every swap with every hop of the route. Returns, per hop, whether the hook needs a verdict, its grade, and whether GuardedSwap would refuse it. Hooks Spar hasn't seen are probed on the spot.",
  },
  {
    name: "spar_check_hook",
    body: "Probe one hook and get the full report: grade, worst gap, failed checks and the runs behind them.",
  },
  {
    name: "spar_get_verdict",
    body: "Read the stored verdict for a hook and whether its code still matches.",
  },
];

export default function Agents() {
  useEffect(() => {
    document.title = "For AI agents | Spar";
  }, []);

  const p = LIAR_REPORT.pool!;
  const preflightBody = {
    chainId: LIAR_REPORT.chainId,
    hops: [
      {
        poolKey: { currency0: p.currency0, currency1: p.currency1, fee: p.fee, tickSpacing: p.tickSpacing, hooks: p.hooks },
        zeroForOne: true,
      },
    ],
  };

  return (
    <div className="doc-page">
      <header className="doc-hero">
        <div className="wrap">
          <h1>Stop your agent trading through hooks that lie</h1>
          <p className="lede">
            An agent sets its minimum output from a quote. A hook that charges more on the real trade takes its cut
            inside that slippage allowance, and no human is watching. Spar puts the check in the agent's path and
            enforces it on-chain.
          </p>
        </div>
      </header>

      <div className="wrap doc-body">
        <section className="doc-section" aria-labelledby="install-h">
          <h2 id="install-h">Install</h2>
          <ol className="doc-steps">
            <li>
              <h3>Add the MCP server</h3>
              <p>A stdio server with three read-only tools. It talks to the engine API.</p>
              <CopyBlock
                title="Claude Code"
                copyLabel="Copy the MCP install command"
                code={`claude mcp add spar -e SPAR_ENGINE_URL=${ENGINE_URL} -- npx tsx /path/to/spar-hooks/agent/mcp/server.ts`}
                lang="sh"
              />
              <ul className="tool-list">
                {TOOLS.map((t) => (
                  <li key={t.name}>
                    <code>{t.name}</code>
                    <span>{t.body}</span>
                  </li>
                ))}
              </ul>
            </li>
            <li>
              <h3>Add the hook-vetting skill</h3>
              <p>
                The skill tells the agent when to call the tools and what to do with the answer: never route through a
                FAIL, route a WARN only when the user agreed, and when a route is refused, find other pools and check
                again.
              </p>
              <CopyBlock title="Claude Code" copyLabel="Copy the skill install command" code={`cp -r /path/to/spar-hooks/agent/skills/hook-vetting ~/.claude/skills/`} lang="sh" />
            </li>
            <li>
              <h3>Swap through GuardedSwap</h3>
              <p>
                The agent's own check can be skipped or wrong. GuardedSwap can't: it refuses unverified hooks in the same
                transaction as the swap.
              </p>
            </li>
          </ol>
        </section>

        <section className="doc-section doc-two" aria-labelledby="preflight-h">
          <div>
            <h2 id="preflight-h">Preflight a route</h2>
            <p className="doc-intro">
              Before building a swap, ask whether GuardedSwap would accept every hop. This is the sample liar hook's pool;
              the answer is no.
            </p>
            <CopyBlock
              title="HTTP"
              code={[
                `curl -s -X POST ${ENGINE_URL}/v1/preflight \\`,
                `  -H 'content-type: application/json' \\`,
                `  -d '${JSON.stringify(preflightBody)}'`,
              ].join("\n")}
              lang="sh"
            />
          </div>
          <div>
            <h2 id="onchain-pre-h">Or ask the contract</h2>
            <p className="doc-intro">
              <code>preflight</code> is a view function on GuardedSwap. It returns what <code>swapExactIn</code> would
              refuse, without trading.
            </p>
            <CopyBlock
              title="viem"
              code={[
                `const [ok, badHop, reason] = await client.readContract({`,
                `  address: GUARDED_SWAP,`,
                `  abi: guardedSwapAbi,`,
                `  functionName: "preflight",`,
                `  args: [path, false], // allowWarn = false`,
                `});`,
                `if (!ok) throw new Error(\`hop \${badHop} refused: \${reason}\`);`,
              ].join("\n")}
              lang="ts"
            />
          </div>
        </section>

        <section className="doc-section" aria-labelledby="guarantee-h">
          <h2 id="guarantee-h">What GuardedSwap guarantees</h2>
          <p className="doc-intro">For every hop, in order, inside the swap transaction:</p>
          <ol className="guarantee">
            <li>
              <h3>Hooks that can't touch swaps pass</h3>
              <p>No beforeSwap, afterSwap or return-delta flags and a static fee: the hook can't change the price, so no verdict is needed. Uniswap's router uses the same rule.</p>
            </li>
            <li>
              <h3>Everything else needs a passing verdict</h3>
              <p>
                VerdictRegistry must hold a PASS for this hook, or a WARN when the caller allows it. Otherwise:{" "}
                <code>HookNotCleared</code>.
              </p>
            </li>
            <li>
              <h3>The code must be the code that was tested</h3>
              <p>
                The hook's current code hash must equal the verdict's. Otherwise: <code>HookCodeChanged</code>.
              </p>
            </li>
            <li>
              <h3>Every hop gets its own minimum</h3>
              <p>
                Each hop's output must meet its own floor, which Uniswap's router leaves optional. Otherwise:{" "}
                <code>HopSlippage</code>. Then the final output must meet the overall minimum.
              </p>
            </li>
          </ol>
          <p className="doc-intro">
            See it refuse: the <Link to={`/hook/${LIAR_REPORT.chainId}/${LIAR_REPORT.hook}`}>sample liar hook's report</Link>{" "}
            shows the verdict GuardedSwap reads.
          </p>
        </section>
      </div>
    </div>
  );
}
