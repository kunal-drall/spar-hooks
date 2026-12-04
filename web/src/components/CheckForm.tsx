import { useId, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useEngine } from "../engine";
import { CHECK_CHAINS, isAddress, isPoolId } from "../format";
import { sampleHooks } from "../samples";

/** The check box: chain, hook address, optional pool id. Starts a probe on the report page. */
export function CheckForm({ id }: { id?: string }) {
  const nav = useNavigate();
  const uid = useId();
  const { state } = useEngine();
  const samples = sampleHooks(state?.mode);
  const [chainId, setChainId] = useState(31337);
  const [hook, setHook] = useState("");
  const [pool, setPool] = useState("");
  const [touched, setTouched] = useState(false);

  const hookErr = touched && !isAddress(hook) ? "Enter a 20-byte address: 0x followed by 40 hex characters." : null;
  const poolErr = touched && pool.trim() && !isPoolId(pool) ? "A pool id is 0x followed by 64 hex characters." : null;

  function submit(e: FormEvent) {
    e.preventDefault();
    setTouched(true);
    if (!isAddress(hook) || (pool.trim() && !isPoolId(pool))) return;
    const q = new URLSearchParams({ run: "1" });
    if (pool.trim()) q.set("pool", pool.trim().toLowerCase());
    nav(`/hook/${chainId}/${hook.trim().toLowerCase()}?${q}`);
  }

  return (
    <form className="check-form" onSubmit={submit} noValidate id={id} aria-label="Check a hook">
      <div className="check-form-grid">
        <div className="field field-chain">
          <label htmlFor={`${uid}-chain`}>Chain</label>
          <select id={`${uid}-chain`} value={chainId} onChange={(e) => setChainId(Number(e.target.value))}>
            {CHECK_CHAINS.map((c) => (
              <option key={c.id} value={c.id}>
                {c.short} ({c.id})
              </option>
            ))}
          </select>
        </div>
        <div className="field field-hook">
          <label htmlFor={`${uid}-hook`}>Hook address</label>
          <input
            id={`${uid}-hook`}
            type="text"
            className="mono-input"
            inputMode="text"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="0x…"
            value={hook}
            onChange={(e) => setHook(e.target.value)}
            aria-invalid={hookErr ? true : undefined}
            aria-describedby={hookErr ? `${uid}-hook-err` : undefined}
          />
          {hookErr && (
            <span className="error-text" id={`${uid}-hook-err`}>
              {hookErr}
            </span>
          )}
        </div>
        <div className="field field-pool">
          <label htmlFor={`${uid}-pool`}>
            Pool id <span className="muted">(optional)</span>
          </label>
          <input
            id={`${uid}-pool`}
            type="text"
            className="mono-input"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="Spar picks the most liquid pool"
            value={pool}
            onChange={(e) => setPool(e.target.value)}
            aria-invalid={poolErr ? true : undefined}
            aria-describedby={poolErr ? `${uid}-pool-err` : undefined}
          />
          {poolErr && (
            <span className="error-text" id={`${uid}-pool-err`}>
              {poolErr}
            </span>
          )}
        </div>
        <button type="submit" className="btn btn-yellow check-submit">
          Run the crash test
        </button>
      </div>
      <div className="check-samples">
        <span className="check-samples-label" id={`${uid}-samples`}>
          Sample hooks on the local demo chain:
        </span>
        <ul aria-labelledby={`${uid}-samples`}>
          {samples.map((d) => (
            <li key={d.key}>
              <button
                type="button"
                className="sample-btn"
                onClick={() => {
                  setChainId(d.chainId);
                  setHook(d.hook);
                  setPool("");
                  setTouched(false);
                }}
              >
                <span className="sample-name">{d.label}</span>
                {d.blurb && <span className="sample-blurb">{d.blurb}</span>}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </form>
  );
}
