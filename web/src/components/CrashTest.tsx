import type { CSSProperties, ReactNode } from "react";
import { fmtAmount, fmtInt, fmtPct } from "../format";

interface Props {
  quoteOut: string | null;
  tradeOut: string | null;
  /** From the report; recomputed from amounts when missing. */
  gapBps?: number | null;
  symbol: string;
  decimals: number;
  quoteLabel?: string;
  tradeLabel?: string;
  caption?: ReactNode;
  /** Play the crush once on mount. */
  animate?: boolean;
  size?: "lg" | "md";
}

function ratio(a: string | null, b: string | null): number {
  if (!a || !b) return 0;
  try {
    const A = BigInt(a);
    const B = BigInt(b);
    if (A === 0n) return 0;
    return Number((B * 1_000_000n) / A) / 1_000_000;
  } catch {
    return Number(b) / Number(a);
  }
}

/**
 * The crash test: what the quote promised against what the trade delivered.
 * The part of the trade the hook kept is drawn as hazard stripes and measured in bps.
 */
export function CrashTest({
  quoteOut,
  tradeOut,
  gapBps,
  symbol,
  decimals,
  quoteLabel = "Quoted",
  tradeLabel = "Received",
  caption,
  animate = false,
  size = "lg",
}: Props) {
  const reverted = tradeOut === null;
  const r = reverted ? 0 : ratio(quoteOut, tradeOut);
  const scale = Math.max(1, r); // a trade that beats its quote extends past 100%
  const quoteW = 1 / scale;
  const tradeW = r / scale;
  const gap =
    gapBps ?? (reverted ? 10000 : quoteOut && tradeOut ? Math.round((1 - r) * 10000) : null);
  const hasGap = reverted || (gap !== null && gap > 0);

  const vars = {
    "--quote-w": quoteW,
    "--trade-w": tradeW,
    "--gap-left": `${tradeW * 100}%`,
    "--gap-w": `${Math.max(0, quoteW - tradeW) * 100}%`,
  } as CSSProperties;

  const q = fmtAmount(quoteOut, decimals);
  const t = reverted ? "reverted" : fmtAmount(tradeOut, decimals);
  const summary = reverted
    ? `${quoteLabel}: ${q} ${symbol}. ${tradeLabel}: nothing, the trade reverted.`
    : `${quoteLabel}: ${q} ${symbol}. ${tradeLabel}: ${t} ${symbol}. ${
        gap && gap > 0 ? `${fmtInt(gap)} basis points less than quoted.` : "No gap."
      }`;

  return (
    <figure
      className={`crash crash-${size}${animate ? " crash-animate" : ""}${hasGap ? " crash-has-gap" : " crash-clean"}`}
      style={vars}
    >
      {caption && <figcaption className="crash-caption">{caption}</figcaption>}
      <p className="visually-hidden">{summary}</p>
      <div className="crash-body" aria-hidden="true">
        <div className="crash-ruler">
          {[0, 25, 50, 75, 100].map((p) => (
            <span key={p} className={p === 25 || p === 75 ? "minor" : undefined} style={{ left: `${(p / 100) * quoteW * 100}%` }}>
              {p === 100 ? "100% of quote" : p === 0 ? "0" : `${p}%`}
            </span>
          ))}
        </div>

        <div className="crash-row crash-row-quote">
          <span className="crash-label">{quoteLabel}</span>
          <span className="crash-value num">
            {q} <span className="crash-sym">{symbol}</span>
          </span>
          <div className="crash-track">
            <div className="crash-bar crash-bar-quote" />
          </div>
        </div>

        <div className="crash-row crash-row-trade">
          <span className="crash-label">{tradeLabel}</span>
          <span className={`crash-value num${hasGap ? " is-short" : ""}`}>
            {t} {!reverted && <span className="crash-sym">{symbol}</span>}
          </span>
          <div className="crash-track">
            {hasGap && <div className="crash-gap" />}
            <div className="crash-bar crash-bar-trade" />
            <div className="crash-quote-line" />
          </div>
        </div>

        <div className="crash-dim">
          {hasGap ? (
            <div className="crash-dim-mark">
              <span className="crash-dim-line" />
              <span className="crash-dim-label">
                <strong className="num">{reverted ? "Reverted" : `${fmtInt(gap ?? 0)} bps`}</strong>
                <span>
                  {reverted ? "the trade returned nothing" : `${fmtPct(gap)} less than quoted`}
                </span>
              </span>
            </div>
          ) : (
            <div className="crash-dim-clean">
              <strong className="num">{gap && gap < 0 ? `+${fmtInt(-gap)} bps` : "0 bps"}</strong>
              <span>{gap && gap < 0 ? "Received more than quoted" : "Received exactly what was quoted"}</span>
            </div>
          )}
        </div>
      </div>
    </figure>
  );
}
