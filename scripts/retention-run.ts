// Retention job: deletes operational data past its documented retention (see docs/PRIVACY.md).
//   npm run retention:run        (schedule daily)
// Never touches audit logs or financial records (invoices, payments). Idempotent.
import { existsSync, readFileSync } from "node:fs";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const { runRetention, retentionConfig } = await import("../src/modules/privacy/account");
const { closeAppPool } = await import("../src/db/pool");

const cfg = retentionConfig();
console.log(`Retention run at ${new Date().toISOString()} with`, cfg);
console.log("Deleted:", await runRetention(new Date(), cfg));
await closeAppPool();
