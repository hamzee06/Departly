// Applies ALL migrations as a NON-superuser database owner (the situation on managed Postgres) and checks the result.
// Local or CI only. Needs DATABASE_OWNER_URL pointing at a SUPERUSER, used just to create the throwaway role/database.
//   npx tsx scripts/nonsuper-migration-check.ts
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const su = new URL(process.env.DATABASE_OWNER_URL!);
if (!["localhost", "127.0.0.1"].includes(su.hostname)) throw new Error("local/CI only");
const app = new URL(process.env.DATABASE_APP_URL!);
const NS_ROLE = "leaveby_owner_ns", NS_PW = "ns_owner_pw", DB = "leaveby_ns";
const url = (user: string, pw: string, db: string) => { const u = new URL(su.toString()); u.username = user; u.password = pw; u.pathname = `/${db}`; return u.toString(); };

const admin = new pg.Client({ connectionString: url(su.username, decodeURIComponent(su.password), "postgres") });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
if (!(await admin.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [NS_ROLE])).rowCount) await admin.query(`CREATE ROLE ${NS_ROLE} LOGIN PASSWORD '${NS_PW}' NOSUPERUSER NOBYPASSRLS CREATEROLE`);
await admin.query(`CREATE DATABASE ${DB} OWNER ${NS_ROLE}`);
let ok = false;
try {
  const r = spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/migrate.ts"], {
    env: { ...process.env, DATABASE_OWNER_URL: url(NS_ROLE, NS_PW, DB), DATABASE_APP_URL: app.toString() }, encoding: "utf8",
  });
  process.stdout.write(r.stdout.split("\n").filter((l) => /applied|Migrating|rror/.test(l)).join("\n") + "\n");
  if (r.status !== 0) { console.error(r.stderr.split("\n").slice(0, 12).join("\n")); throw new Error("migrations FAILED under a non-superuser owner"); }
  const c = new pg.Client({ connectionString: url(NS_ROLE, NS_PW, DB) });
  await c.connect();
  const owner = (await c.query("SELECT rolsuper FROM pg_roles WHERE rolname = current_user")).rows[0];
  const noRls = (await c.query("SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND NOT c.relrowsecurity AND c.relname<>'schema_migrations'")).rows;
  const appRole = (await c.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname=$1", [app.username])).rows[0];
  // the app role (not the owner) must be subject to RLS and see nothing without a tenant context
  const a = new pg.Client({ connectionString: url(app.username, decodeURIComponent(app.password), DB) });
  await a.connect();
  const bare = (await a.query("SELECT count(*)::int n FROM memberships")).rows[0].n;
  const planCount = (await a.query("SELECT count(*)::int n FROM subscription_plans")).rows[0].n;
  await a.end(); await c.end();
  console.log(`owner superuser=${owner.rolsuper}; tables without RLS=[${noRls.map((x) => x.relname)}]; app role superuser=${appRole.rolsuper} bypassrls=${appRole.rolbypassrls}; rows visible without context=${bare}; seeded plans readable=${planCount}`);
  ok = !owner.rolsuper && noRls.length === 0 && !appRole.rolsuper && !appRole.rolbypassrls && bare === 0 && planCount >= 3;
  if (!ok) throw new Error("post-migration checks failed");
} finally {
  if (process.env.KEEP_DB === "1") console.log(`database ${DB} kept: DATABASE_OWNER_URL=${url(NS_ROLE, NS_PW, DB)} DATABASE_APP_URL=${url(app.username, decodeURIComponent(app.password), DB)}`);
  else await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.end();
}
console.log("NON-SUPERUSER MIGRATION CHECK PASSED");
