import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { detectEngine, setDemoForced, type EngineState } from "./api";

interface EngineCtx {
  /** null while the health check runs. */
  state: EngineState | null;
  retry: () => void;
  setDemo: (on: boolean) => void;
}

const Ctx = createContext<EngineCtx>({ state: null, retry: () => {}, setDemo: () => {} });

export function EngineProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<EngineState | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let alive = true;
    setState(null);
    detectEngine().then((s) => alive && setState(s));
    return () => {
      alive = false;
    };
  }, [nonce]);

  const retry = useCallback(() => setNonce((n) => n + 1), []);
  const setDemo = useCallback((on: boolean) => {
    setDemoForced(on);
    const url = new URL(window.location.href);
    url.searchParams.delete("demo");
    window.history.replaceState(window.history.state, "", url);
    setNonce((n) => n + 1);
  }, []);

  return <Ctx.Provider value={{ state, retry, setDemo }}>{children}</Ctx.Provider>;
}

export const useEngine = () => useContext(Ctx);
