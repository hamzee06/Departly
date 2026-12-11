# Privacy, data subject rights and retention

> Engineering documentation, **not legal advice.** Lawful bases, privacy notices, retention periods and processor contracts must be confirmed by your data-protection lead or a solicitor before launch. Items marked **[DECISION]** need a business/legal choice.

## Principles built into the product
- Home addresses, commute lines, routines and notifications are treated as **sensitive personal data**. They are owner-only in the database: there is **no** access policy for company admins or the platform admin, and the only employer-facing numbers are aggregates with a minimum group size of 5 (enforced in SQL).
- Employees keep control: they can **view and withdraw each consent**, **download all their data**, **leave an organisation**, and **permanently delete their account** — all from `/app/account`.
- Nothing is sent to a third party without an affirmative, recorded, withdrawable consent (home/work postcodes to TfL for live journey planning).

## Where personal data lives
| Data | Table(s) | Visible to |
|---|---|---|
| Name, email, password hash | `users` | The person; admins of their organisation see **name + email + status** only (column-level grants hide the hash from the app role entirely) |
| Org membership, role, department, licence | `memberships`, `licences` | Org admins; the person |
| Home/work address, arrival time, working days, typical journey time, travel modes | `commute_profiles` | **Only the person** |
| Lines used | `commute_lines` | **Only the person** (aggregates ≥ 5 reach admins via one DB function) |
| Channel choices, WhatsApp number, workplace-alert opt-in | `notification_preferences` | **Only the person** |
| Consent events (append-only) | `consents` | **Only the person** |
| Notifications and delivery status | `notifications` | **Only the person**; platform admin sees counts only |
| Sign-ins (hashed token, expiry, user agent, IP) | `sessions` | The person (export) |
| Actions performed (no commute data) | `audit_logs` | Org admins (own org), platform admin |
| Invitation emails | `invitations` | Org admins |
| API keys (hash only), webhook endpoints (URL, encrypted secret) | `api_keys`, `webhook_endpoints` | Org admins of that organisation; the key hash and secret are not selectable by the app role at all |
| Webhook events (name, email, role, status, department of a member) | `webhook_deliveries` | Org admins (delivery status); the payload goes to the **customer's own endpoint**. Erasure produces a removal event with no personal data. Kept 30 days |

## Data subject rights (UK GDPR)
| Right | How it is met | Where |
|---|---|---|
| Access / portability | **Download my data** — complete JSON (account, memberships, commute profile, lines, preferences, consents, notifications, activity, sessions); never secrets or anyone else's data; audit-logged | `/app/account/export`, `account_export()` |
| Rectification | Name editable; addresses/schedule editable in setup; **email change is not built yet** (needs verification) | `/app/account`, `/app/onboarding` |
| Erasure | **Delete my account** (password + typed `DELETE`): deletes the person and everything keyed to them; org-held invitation emails are anonymised; audit rows keep the event **without the person** | `account_delete()` |
| Restriction / objection / withdrawal of consent | Per-consent **Turn off** buttons (effective immediately, recorded); alerts, WhatsApp and live planning each independently | `/app/account` |
| Leaving an employer | **Leave organisation**: licence freed, organisation link removed, personal data kept | `membership_leave()` |

Safeguards: the **sole administrator** of an organisation cannot leave or delete until another administrator exists (so a company is never orphaned); **platform administrators** cannot delete themselves via the app; a wrong password changes nothing; attempts are rate-limited; a confirmation email is sent after a password change or deletion.

**Erasure test:** `tests/integration/privacy.test.ts` discovers every table with a foreign key to `users` from the database catalogue and asserts zero rows remain — so tables added in later phases are covered automatically.

### Handling a request that arrives outside the app (DSAR runbook)
1. Verify identity through the account (sign-in, or a verified email challenge). Do not act on an unauthenticated request.
2. Access: ask the user to use *Download my data*; if they cannot, an operator with owner-level database access runs `SELECT account_export(<id>)` in a session where `app.current_user` is that user, and sends the file securely.
3. Erasure: the user uses *Delete my account*. If they cannot sign in, reset their password via the normal flow first. Never delete by hand-written SQL: the function is the tested path.
4. Respond within one month (UK GDPR) and record the request outside the app.

## Retention
Run `npm run retention:run` **daily**. Defaults (env-overridable; floors prevent accidental over-deletion):

| Data | Kept | Variable (default) |
|---|---|---|
| Notifications (not still queued) | 180 days | `RETENTION_NOTIFICATION_DAYS` (min 30) **[DECISION]** |
| Transport poll log | 90 days | `RETENTION_POLL_RUN_DAYS` (min 7) |
| Resolved disruption history | 730 days (reports look back ≤ 26 weeks) | `RETENTION_INCIDENT_DAYS` (min 200) |
| Expired sessions / used or expired reset tokens | 1 day / 7 days | fixed |
| Processed billing webhook events | 400 days | fixed |
| **Audit logs** | **Not purged** — contain no commute data; actor removed on erasure **[DECISION: set a period]** | — |
| **Invoices and payments** | **Not purged** — financial/legal retention (typically 6 years in the UK) **[DECISION]** | — |
| Morning-routine sessions and task runs | 400 days (`retention_purge`), or immediately via "Delete my routine history" | fixed |
| Commute profile, lines, preferences, consents | Until the account is deleted | — |

**Subscription expiry never deletes customer data automatically** (billing policy). Data of a company that ends its subscription stays read-only/retained until a documented retention period you choose **[DECISION]**.

## Third parties and processors
| Recipient | What | Basis / control |
|---|---|---|
| Transport for London | Home + work **postcodes only**, only for users who opted in to live planning; line-status requests carry no user data | Explicit consent, withdrawable; attribution shown. Confirm TfL's current terms |
| Customer endpoints (webhooks) and API clients | Account-level HR data of the customer's OWN members (name, email, role, status, department). Never commute, address, route or routine data | Configured and controlled by the customer's administrators; signed, https-only, SSRF-guarded **[DECISION: add a clause to your customer terms making the customer responsible for the receiving system]** |
| Email provider (SMTP) | Recipient address + message text | Choose a provider with a DPA **[DECISION]**; only local SMTP tested so far |
| WhatsApp provider | — | **Not connected**; nothing is sent |
| Payment provider | — | **Not chosen**; manual invoices only |
| Hosting / database / backups | All data | **[DECISION]** region, DPA, encryption at rest |

## Backups
Erasure removes data from the live database immediately. Backups are point-in-time copies: **[DECISION]** define the backup retention (e.g. 30 days) and the rule that an erased account is re-erased if a backup is ever restored (keep a log of erasure requests outside the backup). No backup/restore procedure exists yet (Phase 7).

## Known gaps
Email change with verification · formal privacy notice text and cookie/consent wording (only one essential session cookie is used; no analytics/marketing cookies) · data-processing agreements · a defined retention period for audit logs and ended-company data · backups policy · breach-response runbook · a record of processing activities (RoPA) · DPIA recommended given commute/location data.
