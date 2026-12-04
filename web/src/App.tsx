import { lazy, Suspense, useEffect } from "react";
import { Link, Route, Routes, useLocation } from "react-router-dom";
import { Shell } from "./components/Shell";
import { EngineProvider } from "./engine";
import Landing from "./pages/Landing";

const Report = lazy(() => import("./pages/Report"));
const Developers = lazy(() => import("./pages/Developers"));
const Agents = lazy(() => import("./pages/Agents"));
const Reports = lazy(() => import("./pages/Reports"));

function ScrollToTop() {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);
  return null;
}

function NotFound() {
  return (
    <div className="wrap section">
      <div className="prose">
        <h1>No page here</h1>
        <p>
          Check the address, or <Link to="/">go to the check box</Link> to test a hook.
        </p>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <EngineProvider>
      <ScrollToTop />
      <Shell>
        <Suspense fallback={<div className="wrap section muted">Loading…</div>}>
          <Routes>
            <Route path="/" element={<Landing />} />
            <Route path="/hook/:chainId/:address" element={<Report />} />
            {/* The agent's MCP server links to /report/:chainId/:hook. */}
            <Route path="/report/:chainId/:address" element={<Report />} />
            <Route path="/reports" element={<Reports />} />
            <Route path="/developers" element={<Developers />} />
            <Route path="/agents" element={<Agents />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </Suspense>
      </Shell>
    </EngineProvider>
  );
}
