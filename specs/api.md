# Engine HTTP API, v1

Served by `probe/` at `http://localhost:8787`. JSON everywhere. CORS open for the web dev server. Types: `specs/report.ts`.

| Method | Path | Body or params | Returns |
|---|---|---|---|
| POST | `/v1/probe` | `{ chainId, hook, poolId? }` | `202 { id }` (a `ProbeJob` id). Re-probing the same hook within 10 min returns the cached job. |
| GET | `/v1/probe/:id` | | `ProbeJob` (steps so far, and `report` when done) |
| GET | `/v1/probe/:id/events` | | Server-sent events: `step` (a `ProbeStep`), `run` (a `Run`), `done` (the `Report`), `error` (`{ message }`) |
| GET | `/v1/reports/:chainId/:hook` | | Latest `Report` for that hook, or 404 |
| GET | `/v1/reports?grade=&chainId=&limit=` | | `{ items: ReportSummary[] }` where a summary is `{ id, chainId, hook, grade, maxGapBps, summary, probedAt }` |
| GET | `/v1/verdicts/:chainId/:hook` | | The on-chain verdict decoded from `VerdictRegistry`, plus `{ cleared: boolean, codehashMatches: boolean \| null }` |
| POST | `/v1/preflight` | `{ chainId, hops: [{ poolKey: { currency0, currency1, fee, tickSpacing, hooks }, zeroForOne }] }` | `{ ok, hops: [{ hook, needsVerdict, grade \| null, cleared, reason? }] }`. For agents, before they build a swap. |
| GET | `/v1/stats` | | Aggregate numbers from the real-world run: `{ chains: [{ chainId, hooksProbed, pass, warn, fail, medianGapBps, worstGapBps }], updatedAt }`. Aggregates only, no hook addresses. |
| GET | `/v1/badge/:chainId/:hook.svg` | | An SVG badge with the grade |
| GET | `/v1/health` | | `{ ok, version, chains: number[] }` |

Errors: `{ error: string }` with a 4xx or 5xx status.

The CLI shares the same core:

```
spar check <hook> --chain base [--pool <poolId>] [--json] [--rpc <url>]
spar serve [--port 8787]
spar scan --chain base --from research/targets.json   # real-world run, aggregates to probe/data/stats.json
```
