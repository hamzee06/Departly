# Security review (Phase 7)

Scope: the whole application as of migration 017. Method: code review of every trust boundary, catalogue-driven automated tests, adversarial browser tests, dependency audit. **This is an internal review, not a penetration test.** Commission an independent test before handling real customer data.

## Findings from this review
| ID | Severity | Finding | Status |
|---|---|---|---|
| SEC-1 | Medium | The Content-Security-Policy allowed inline scripts and styles | **Fixed**: per-request nonce CSP (`src/proxy.ts`), no `unsafe-inline`/`unsafe-eval` for scripts, no `strict-dynamic` (so DOM-injected scripts are blocked too; verified in a real browser). Inline style *attributes* are still allowed |
| SEC-2 | Medium | Rate limiting was per-process, so it multiplied by the number of instances | **Fixed**: Postgres-backed atomic counters, hashed keys, in-process fallback if the DB is unreachable |
| SEC-3 | Medium (found by test before release) | New `worker_status()` guard evaluated to NULL (not false) for users without an org role, letting any signed-in user read worker heartbeats | **Fixed** (migration 017, `COALESCE`). All other guards use `IS DISTINCT FROM` |
| SEC-4 | Low | API bodies were read fully before the size check | **Fixed**: `Content-Length` checked first |
| SEC-5 | Low | `Permissions-Policy` allowed geolocation although the app never uses it | **Fixed**: `geolocation=()` |
| SEC-6 | Low | API/JSON responses had no CSP | **Fixed**: `default-src 'none'` on `/api/*` |
| SEC-7 | Info | No server-side error visibility | **Added**: structured redacted logs, `instrumentation.ts` hook, optional `ERROR_WEBHOOK_URL` |

## Verified properties (automated)
- RLS enabled on every table but the migration ledger (which the app role cannot read); app role is neither superuser nor BYPASSRLS; catalogue-driven sweeps prove an org-A admin reads nothing of org B in any org-keyed table, an employee reads nothing of other people in any user-keyed table, admins read no personal table at all, cross-tenant UPDATE/DELETE affect 0 rows; 300 concurrent interleaved tenant transactions never mix context.
- Authentication: argon2 hashing, hashed session/reset/invitation/API-key tokens, httpOnly SameSite cookie, login throttling per IP and per account (same response for unknown accounts), flash messages via server-set cookie (no URL text injection), open-redirect guard, CSRF via Next server-action origin check (cross-origin form test).
- Integrations: API keys hash-only and column-hidden, act as the creating admin and die with that role; webhook secrets AES-256-GCM, SSRF guarded at save time and connect time, HMAC signatures with replay window, no redirects, payloads account-level only; erasure events carry no personal data.
- Input: zod validation, CSV formula-injection neutralised, NUL/control-character hygiene, request size caps.
- Headers: nonce CSP, nosniff, frame DENY, HSTS, COOP, referrer policy, no `X-Powered-By`, `no-store` on API/exports.
- Supply chain: `npm audit` 0 vulnerabilities; lockfile committed (no git history exists yet).

## Known residual risks / not covered
1. Not independently penetration-tested; no automated DAST/SAST in CI (there is no CI yet).
2. Inline style attributes remain allowed (cannot execute script).
3. Migrations and the full suite pass under a non-superuser owner locally (and CI re-checks on PostgreSQL 16), but not yet on a managed provider, where privileges differ. **Verify on staging.**
4. Email addresses are not verified at signup; no MFA; no password breach-list check; no email-change flow; no account lockout notification emails.
5. In-memory fallback limiter and the TfL planner cache are per process.
6. Version control and CI now exist (secret scan, audit, typecheck, build, tests). They have not run on a hosted runner yet; branch protection must be enabled on the remote.
7. Secrets management, WAF/DDoS protection, network policy and database encryption at rest are infrastructure decisions not yet made.
8. Super-admin accounts have no MFA or IP restriction; they can read counts and operate billing but not personal data (RLS), yet remain high-value targets.
