# LeaveBy public API (v1) and webhooks

Machine-readable description: `GET /api/v1/openapi.json`. Available on plans that include **HR integrations** (Enterprise by default; plans are data, set by the super admin).

## What the API can and cannot do
- It carries **account-level HR data only**: name, email, role, status, department. It also exposes the same privacy-protected **aggregate** commute report as the company area (groups smaller than the minimum size are `null`).
- It can **never** return anyone's address, route, journey history or morning routine. No endpoint exists for them and the database gives administrators no access to those tables.
- It never removes or suspends anyone. Provisioning is **invitation-based**; people who are in LeaveBy but missing from your HR list are only *reported*.

## Authentication
Create a key under **Company > Integrations**. The key (`lbk_...`) is shown **once**; only its SHA-256 hash is stored. Send it as `Authorization: Bearer lbk_...`.
- Scopes: `roster:read`, `roster:write`, `reports:read`. Keys can expire (90 days / 1 year / never) and be revoked instantly.
- A key acts with the rights of the administrator who created it and **stops working if that person stops being an active administrator**, if the organisation is suspended, or if the plan no longer includes integrations (HTTP 402).
- Browser sessions/cookies are not accepted. Limits: 120 requests/minute per key (429 + `Retry-After`).
- Errors: `{"error":{"code":"unauthorized|forbidden|plan_required|subscription_blocked|bad_request|rate_limited|internal","message":"..."}}`. A bad key never reveals whether it exists.

## Endpoints
| Method and path | Scope | Purpose |
|---|---|---|
| `GET /api/v1/roster?page=1&pageSize=100` | roster:read | People (max 500 per page) |
| `POST /api/v1/roster/diff` `{ "people": [{ "email", "department?" }] }` | roster:read | Compare your HR list with LeaveBy. **Changes nothing.** Returns `toInvite`, `alreadyMembers`, `alreadyInvited`, `inLeaveByNotInHr` |
| `POST /api/v1/roster/invitations` same body, max 200 | roster:write | Sends invitations through the same validated import path as the UI (duplicates, format, licences, audit log). Returns a per-person outcome |
| `GET /api/v1/reports/commute?weeks=8` | reports:read | Aggregate report (`null` = hidden small group) |

## Webhooks
Create endpoints under **Company > Integrations** (https only; max 5). Events: `member.joined`, `member.updated`, `member.suspended`, `member.reactivated`, `member.removed`, plus `webhook.test`.
```json
{ "id": "uuid", "type": "member.joined", "createdAt": "2026-12-10T09:00:00Z", "organisationId": "uuid",
  "data": { "membershipId": "uuid", "email": "a@b.com", "fullName": "...", "role": "employee", "status": "active", "department": "Finance" } }
```
When someone erases their account the `member.removed` event contains only `membershipId`, `status`, `erased: true`.

### Verify every request
Headers: `LeaveBy-Signature: t=<unix>,v1=<hex>`, `LeaveBy-Event-Id`, `LeaveBy-Event-Type`, `LeaveBy-Delivery-Attempt`.
`v1 = HMAC-SHA256(secret, t + "." + rawBody)`. Compute it over the **raw** body, compare in constant time, and reject if `|now - t| > 300` seconds. Deduplicate on `LeaveBy-Event-Id` (delivery is at-least-once).
```js
const mac = crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
```
### Delivery behaviour
2xx = success. Anything else is retried at 1 min, 5 min, 25 min, 2 h, 6 h (6 attempts), then marked *gave up*. No redirects are followed; 8 s timeout. An endpoint failing continuously for 6 hours (and at least 15 attempts) is disabled; **events that occur while it is disabled are not queued**, so resynchronise with `GET /api/v1/roster` after re-enabling. Delivery history is kept 30 days. The worker (`npm run worker`) sends them; without it nothing is delivered.
### Security
URLs must be https, without credentials, and must not point at private, loopback, link-local (cloud metadata) or internal names. The check is repeated against the **resolved address at connection time** (DNS-rebinding defence). Secrets are encrypted at rest (AES-256-GCM, `INTEGRATION_ENCRYPTION_KEY`) and can be rotated; the new secret is shown once.
