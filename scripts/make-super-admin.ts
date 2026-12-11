// Usage: npm run admin:grant -- someone@example.com
// Runs as the DB OWNER (out-of-band). There is deliberately no web path to become a super admin.
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const email = process.argv[2];
if (!email) throw new Error("Usage: npm run admin:grant -- <email>");
const url = process.env.DATABASE_OWNER_URL;
if (!url) throw new Error("DATABASE_OWNER_URL is required");
console.log(`Target: ${new URL(url).host}${new URL(url).pathname}`);

const c = new pg.Client({ connectionString: url });
await c.connect();
try {
  await c.query("BEGIN");
  const r = await c.query("UPDATE users SET platform_role = 'super_admin' WHERE lower(email) = lower($1) RETURNING id", [email]);
  if (!r.rowCount) throw new Error("No such user. Register the account first.");
  await c.query("INSERT INTO audit_logs (actor_user_id, action, target_type, target_id) VALUES ($1,'platform.super_admin_granted','user',$1::text)", [r.rows[0].id]);
  await c.query("COMMIT");
  console.log(`${email} is now a super admin.`);
} catch (e) {
  await c.query("ROLLBACK");
  throw e;
} finally {
  await c.end();
}
