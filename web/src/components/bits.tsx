import { useEffect, useRef, useState, type ReactNode } from "react";
import type { CheckStatus, Grade } from "../../../specs/report";

export function GradeStamp({ grade, size = "lg" }: { grade: Grade; size?: "lg" | "sm" }) {
  return (
    <span className={`stamp stamp-${size}`} data-grade={grade}>
      {grade}
    </span>
  );
}

export function GradeChip({ grade }: { grade: Grade | "None" }) {
  return (
    <span className="grade-chip" data-grade={grade}>
      {grade === "None" ? "None" : grade}
    </span>
  );
}

const STATUS_GLYPH: Record<CheckStatus, string> = {
  pass: "✓",
  warn: "!",
  fail: "✕",
  skip: "–",
  error: "?",
};

export function StatusIcon({ status, label }: { status: CheckStatus; label?: string }) {
  return (
    <span className="status-icon" data-status={status} role="img" aria-label={label ?? status}>
      {STATUS_GLYPH[status]}
    </span>
  );
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Clipboard API blocked (http, iframe): fall back to a hidden textarea.
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

export function CopyButton({
  text,
  label = "Copy",
  ariaLabel,
  className = "",
}: {
  text: string;
  label?: string;
  ariaLabel?: string;
  className?: string;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className={`btn btn-sm btn-ghost copy-btn ${className}`}
      aria-label={state === "idle" ? ariaLabel : undefined}
      onClick={async () => {
        const ok = await copyText(text);
        setState(ok ? "copied" : "failed");
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setState("idle"), 1800);
      }}
    >
      <span aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? "Select and copy" : label}</span>
    </button>
  );
}

export function CopyBlock({
  title,
  description,
  code,
  lang,
  copyLabel,
}: {
  title: ReactNode;
  copyLabel?: string;
  description?: ReactNode;
  code: string;
  lang?: string;
}) {
  return (
    <div className="copy-block">
      <div className="copy-block-head">
        <div>
          <h3 className="copy-block-title">{title}</h3>
          {description && <p className="copy-block-desc">{description}</p>}
        </div>
        <CopyButton text={code} ariaLabel={copyLabel ?? (typeof title === "string" ? `Copy ${title}` : undefined)} />
      </div>
      <pre className="code" data-lang={lang} tabIndex={0} aria-label={typeof title === "string" ? `${title} code` : undefined}>
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function Panel({
  title,
  id,
  aside,
  children,
  className = "",
}: {
  title: ReactNode;
  id?: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`panel ${className}`} aria-labelledby={id ? `${id}-h` : undefined} id={id}>
      <div className="panel-head">
        <h2 id={id ? `${id}-h` : undefined}>{title}</h2>
        {aside && <div className="panel-aside">{aside}</div>}
      </div>
      {children}
    </section>
  );
}
