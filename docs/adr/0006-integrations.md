# ADR 0006 — API keys, webhooks and HR connector architecture

**Status:** accepted (local). 
1. **Bearer API keys, hash-only.** Acts as the creating administrator, re-validated on every call (still an active admin, org active, plan includes integrations). Alternative (service accounts) rejected: more surface and a second identity model for little gain.
2. **Webhook events come from a database trigger** on `memberships`, so every code path (UI, API, privacy erasure, future jobs) emits events atomically, with no chance of forgetting to call a publisher.
3. **Secrets recoverable but encrypted** (AES-256-GCM, env key) because signing needs the plaintext; column-level grants stop the app role selecting them.
4. **SSRF defence at two layers** (save-time syntax check, connect-time resolved-address check, no redirects).
5. **At-least-once delivery** with a lease (`locked_until`), `FOR UPDATE SKIP LOCKED`, exponential back-off, and an idempotency key (`LeaveBy-Event-Id`). Auto-disable requires sustained failure (DEF-019).
6. **No fake connectors.** An interface and an empty registry; the push API and webhooks are the supported integration surface until a vendor connector is built and tested against a real account.
7. **Never auto-remove.** The diff reports leavers; a human (or the customer's own automation calling the existing member actions) decides.
**Consequences:** events while an endpoint is disabled are lost (documented, resync via roster). Single in-process worker (Phase 7 hardening). Migrations 014-015 need sign-off before non-local use.
