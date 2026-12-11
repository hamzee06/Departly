# Operations runbook

| Symptom | Check | Action |
|---|---|---|
| `/api/ready` 503 | Database reachable? Connection limit? | Fix DB; instances recover by themselves. The limiter falls back to per-process counters meanwhile |
| Admin > System health: worker "needs attention" | Which step, last error | `npm run worker:tick` once by hand to see the error. A failing step never blocks the others. If the process is dead, restart it |
| Transport data stale | TfL reachable? `TFL_APP_KEY` valid? | Alerts are NOT sent from stale data; users see "unavailable". Fix key/network |
| Notifications `failed` rising | SMTP credentials/provider status | Delivery retries with back-off; queued items survive |
| A customer's webhook endpoint "disabled (too many failures)" | Their receiver was down 6 h+ | They fix the receiver, re-enable, then resync with `GET /api/v1/roster` (events during the outage were not queued) |
| Customer lost their API key / webhook secret | Not recoverable by design | Revoke and create a new key; rotate the secret |
| Suspected leaked API key | Company > Integrations | Revoke (immediate). Check audit log for `api_key.*` and roster exports |
| Suspected leaked webhook secret | | Rotate it; the old one stops verifying immediately |
| `INTEGRATION_ENCRYPTION_KEY` lost | | Webhook secrets cannot be decrypted: every owner must rotate their secret. Keep the key in the secret manager AND an offline copy |
| Account erasure request after a restore | | Re-run erasure for every request logged since the backup time |
| Rate limiting people behind one office IP | `TRUST_PROXY` set? | Without it all users share the bucket `direct` |
| Need to stop the worker | | Stop the process. Nothing is lost: work is picked up on the next tick |

## Routine tasks
Daily: `billing:run`, `retention:run`. Monthly: restore test. Quarterly: dependency audit (`npm audit`), rotate DB passwords and `TFL_APP_KEY`, review audit log for platform-admin actions, review API keys with no recent use.

## Incident basics
1. Contain (revoke keys, suspend company, disable webhook, stop worker). 2. Preserve logs. 3. Assess personal-data impact: commute/address/routine data is reachable only by its owner (RLS), so look for credential theft or DB-level access. 4. UK GDPR: a notifiable breach must reach the ICO within 72 hours **[DECISION: name the responsible person and write the breach procedure]**.
