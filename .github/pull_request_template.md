## What and why

## Checklist
- [ ] `npx tsc --noEmit`, `npx vitest run`, `npx playwright test` pass locally (CI will re-run them)
- [ ] New table? It has row-level security, tenant policies and a test (the catalogue sweep in `tests/integration/hardening.test.ts` will fail otherwise)
- [ ] New migration? It is additive, numbered in order, and has **not** been run against staging/production without approval
- [ ] No secrets, personal data or real addresses in code, tests, logs or docs
- [ ] User-facing text is calm and honest; transport data is never invented
- [ ] Docs updated (`PROGRESS.md`, `docs/`, an ADR for significant decisions)
