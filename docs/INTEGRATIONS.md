# Integrations architecture and honesty statement

| Capability | Status |
|---|---|
| CSV import (bulk invitations) / CSV export of members and the aggregate report | Built, tested |
| REST API (roster read, diff, invitations, aggregate report) with scoped keys | Built, tested (unit, integration, browser) |
| Signed webhooks for membership events, retries, auto-disable, delivery log | Built, tested (incl. a real local HTTP receiver) |
| Print / "Save as PDF" of the company report | Built via the browser's print dialog. **No server-side PDF generator** exists |
| Platform analytics (counts only) + CSV | Built, tested |
| **Connectors to named HR products** (BambooHR, Workday, HiBob, Personio, Microsoft Entra / SCIM, Google Workspace...) | **Not built.** None has been tested against a real vendor account, so none is claimed. `src/modules/integrations/hr.ts` defines the connector interface and an intentionally empty registry |
| SCIM endpoint | Not built (candidate for the first real connector) |

How to connect an HR system today: have it (or small middleware) call `POST /api/v1/roster/diff` on a schedule, then `POST /api/v1/roster/invitations` for `toInvite`; subscribe a webhook to `member.*` for changes made in LeaveBy.

Design rules enforced in code: invitation-based provisioning only; never auto-suspend/remove; account-level data only; per-organisation isolation by RLS (admin-only policies on `api_keys`, `webhook_endpoints`, `webhook_deliveries`); the secret and key hash are unreadable by the application role; the membership trigger queues events in the same transaction as the change.
