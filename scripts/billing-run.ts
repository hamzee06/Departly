// Subscription lifecycle runner: trial expiry, renewals, payment retries, grace -> suspension, cancellation expiry.
// Schedule this (e.g. hourly via cron / a worker). It is idempotent, so overlapping or repeated runs are safe.
//   npm run billing:run
// Becomes a proper queue worker job in Phase 7. Prints a summary; exits non-zero if any tenant errored.
import { existsSync, readFileSync } from "node:fs";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const { runBillingLifecycle } = await import("../src/modules/billing/lifecycle");
const { closeAppPool } = await import("../src/db/pool");

const target = new URL(process.env.DATABASE_APP_URL ?? "postgres://unset");
console.log(`Billing lifecycle run at ${new Date().toISOString()} against ${target.host}${target.pathname}`);
const actions = await runBillingLifecycle(new Date());
const counts: Record<string, number> = {};
for (const a of actions) counts[a.action] = (counts[a.action] ?? 0) + 1;
console.log(actions.length ? counts : "Nothing to do.");
await closeAppPool();
if (counts.error) process.exit(1);
