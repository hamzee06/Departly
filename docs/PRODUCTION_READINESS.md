# Production-readiness checklist

**Verdict: NOT production-ready.** The application is feature-complete for the planned phases and heavily tested locally, but the items marked OPEN need decisions, accounts or infrastructure that do not exist yet. Nothing below is marked done unless it was actually run.

Legend: DONE (verified, how) | PARTIAL | OPEN (blocking) | DECISION (needs the business)

## Security
| Item | Status |
|---|---|
| Tenant isolation enforced in the database (RLS), tested by catalogue sweep + concurrency test | DONE (local, superuser owner) |
| Migrations 001-017 + full unit/integration suite under a **non-superuser database owner** | DONE locally on the embedded Postgres 19 beta (`npm run db:check-nonsuper`; 473/473 unit+integration and 79/79 browser tests passed against that database). CI repeats the migration check on PostgreSQL 16. **A managed-Postgres staging run is still OPEN** (provider-specific privileges, extensions, pooler) |
| Nonce-based CSP, security headers, SSRF guards, hashed tokens, input hygiene | DONE (browser-verified) |
| `npm audit` clean | DONE (0 vulnerabilities, 2026-12-11) |
| Independent penetration test | **OPEN (blocking)** |
| MFA for super admins and company admins; email verification at signup | OPEN |
| Secrets in a secret manager; `INTEGRATION_ENCRYPTION_KEY` generated, backed up offline | OPEN |
| WAF / DDoS protection / network policy | OPEN (infrastructure) |

## Data protection (UK GDPR)
| Item | Status |
|---|---|
| Export, erasure, leave-organisation, consents, retention job | DONE (tested) |
| Privacy notice, cookie wording, DPAs with SMTP/hosting providers, RoPA, **DPIA** (location/commute data) | **OPEN (blocking, legal)** |
| Retention periods for audit logs and ended companies; backup retention | DECISION |
| Breach procedure and named responsible person | DECISION |

## Reliability and operations
| Item | Status |
|---|---|
| Worker with isolated steps, heartbeats, single-leader lock, admin visibility | DONE (tested) |
| Liveness/readiness endpoints | DONE |
| Rate limiting shared across instances | DONE (Postgres) |
| Structured redacted logging + error hook | DONE; **no monitoring/alerting product connected** (OPEN) |
| Backup/restore: local drill passes | DONE (local only); **managed PITR configured and a real restore tested: OPEN (blocking)** |
| Load test baseline (single laptop) | PARTIAL: no sustained, multi-instance or realistic-volume test; no capacity plan |
| Multiple web instances tested together | OPEN |
| Git repository, CI pipeline (typecheck, secret scan, audit, build, full tests on PostgreSQL 16, non-superuser migration check), Dependabot, PR template, pre-commit hook | DONE as files and committed; **CI has not run yet** (no remote). First push may need small fixes. Branch protection and a release process: OPEN |
| Deployment guide and runbook | DONE (documentation; never executed on real infrastructure) |
| Run the full suite on the production Postgres major version (dev is 19 beta; docker-compose pins 16) | OPEN locally; the CI `tests` job does exactly this on PostgreSQL 16 once pushed |

## Product / commercial
| Item | Status |
|---|---|
| Card payments, webhooks, refunds; VAT/sales tax; invoice PDF | OPEN (provider + tax decisions) |
| Real email provider verified end to end | OPEN (only a local SMTP server tested) |
| TfL production key and open-data terms check; National Rail; WhatsApp Business; geocoding | OPEN (accounts/licences) |
| HR connectors to named products / SCIM | OPEN (none built; API + webhooks exist) |
| Consumer (Individual) billing | OPEN |
| Push notifications for routine alerts | OPEN |

## Exit criteria for a first private beta (suggested)
1. Non-superuser-owner staging run of all migrations and the full test suite on Postgres 16.
2. Managed PITR on, one real restore performed and timed.
3. Error alerts and uptime probes wired to a person.
4. Privacy notice, DPIA and DPAs signed off.
5. Independent security test with findings fixed.
6. A real SMTP provider and TfL key configured.
