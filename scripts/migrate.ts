// Applies migrations/*.sql in order, as the OWNER role. Local/dev/staging/prod are chosen purely by DATABASE_OWNER_URL.
// Prints the target host/db first so a test migration is never confused with a production one.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import pg from "pg";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const ownerUrl = process.env.DATABASE_OWNER_URL;
const appUrl = process.env.DATABASE_APP_URL;
if (!ownerUrl || !appUrl) throw new Error("DATABASE_OWNER_URL and DATABASE_APP_URL are required");

const target = new URL(ownerUrl);
console.log(`Migrating host=${target.hostname}:${target.port} db=${target.pathname.slice(1)}`);
if (!["localhost", "127.0.0.1"].includes(target.hostname) && process.env.CONFIRM_NON_LOCAL_MIGRATION !== "yes") {
  throw new Error(
    "Non-local target. Set CONFIRM_NON_LOCAL_MIGRATION=yes only after the migration plan was reviewed and approved.",
  );
}

const app = new URL(appUrl);
const client = new pg.Client({ connectionString: ownerUrl });
await client.connect();
try {
  // App role: LOGIN, no superuser, no createdb, no BYPASSRLS.
  const exists = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [app.username]);
  const pw = client.escapeLiteral(decodeURIComponent(app.password));
  const role = client.escapeIdentifier(app.username);
  if (exists.rowCount === 0) {
    await client.query(`CREATE ROLE ${role} LOGIN PASSWORD ${pw} NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
  }
  await client.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const done = new Set((await client.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
  for (const f of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(f)) {
      console.log(`skip    ${f}`);
      continue;
    }
    await client.query("BEGIN");
    try {
      await client.query(readFileSync(`migrations/${f}`, "utf8"));
      await client.query("INSERT INTO schema_migrations(name) VALUES ($1)", [f]);
      await client.query("COMMIT");
      console.log(`applied ${f}`);
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    }
  }
} finally {
  await client.end();
}
