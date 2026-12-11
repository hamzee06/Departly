# Load test baseline

Tool: `npm run load:test` (`scripts/load-test.ts`; dependency-free). Setup: production build on one Node process, local embedded PostgreSQL 19 beta on the same Windows laptop, 10 s per endpoint, **20 concurrent clients**, `RATE_LIMIT_IP_SCALE=100` (test only). Date 2026-12-11.

| Endpoint | successful req/s | p50 ms | p95 ms | p99 ms | errors |
|---|---|---|---|---|---|
| GET /api/health (no DB) | 424 | 44 | 74 | 92 | 0 |
| GET /api/ready (DB ping) | 411 | 44 | 71 | 106 | 0 |
| GET /login (server-rendered, CSP nonce) | 202 | 93 | 141 | 217 | 0 |
| GET /api/v1/roster (key auth + RLS query) | 120 requests in total* | 486 | 858 | 979 | 0 |
| GET /api/v1/reports/commute (aggregate SQL) | 120 requests in total* | 268 | 370 | 454 | 0 |

\* Each API key is limited to 120 requests/minute, so only ~120 requests per key succeed; the remaining ~2,300-3,300 per endpoint were correctly answered `429` (the shared limiter working under load, zero 5xx). Latency covers successful requests only, measured while 20 clients were competing.

## How to read this
- It is a **regression baseline on a developer laptop sharing CPU with the database**, not a capacity promise. Re-run on production-like hardware before launch.
- Not yet measured: sustained (hour-long) load, a database with realistic volume (tens of thousands of users), concurrent worker + web load, multi-instance behaviour, TfL under load, SMTP throughput.
- The API paths do ~5 short DB round-trips per request (limiter x2, key auth, entitlement check, query), which is why they are slower than the pages at this concurrency. If needed: cache entitlements briefly per key, or batch the two limiter calls.
- Correctness under concurrency IS tested: `tests/integration/hardening.test.ts` runs 300 interleaved tenant transactions on a shared pool and proves no context or row leaks between tenants; the limiter and webhook delivery have concurrency tests too (`integrations.test.ts`, 20 parallel limiter hits count exactly 1..20, two workers never double-send).
