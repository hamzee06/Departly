// Disaster-recovery DRILL for LOCAL/STAGING use: proves that (1) the schema can be rebuilt from migrations on an empty
// database, (2) all data can be exported and restored into it, and (3) after restoring, integrity and tenant isolation
// still hold. It does NOT replace real backups: production must use the managed database's point-in-time recovery or
// pg_dump/pg_restore (see docs/DEPLOYMENT.md). This script exists because pg_dump is not installed on the dev machine.
//
//   npx tsx scripts/backup-drill.ts
//
// It never touches the source database except to READ it. It creates and finally drops a scratch database
// (default name <source>_drill). The temporary export directory holds personal data and is deleted at the end.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const ownerUrl = process.env.DATABASE_OWNER_URL!;
const appUrl = process.env.DATABASE_APP_URL!;
const src = new URL(ownerUrl);
if (!["localhost", "127.0.0.1"].includes(src.hostname)) throw new Error("The drill only runs against a local database.");
const srcDb = src.pathname.slice(1);
const drillDb = `${srcDb}_drill`;
const withDb = (u: string, db: string) => { const x = new URL(u); x.pathname = `/${db}`; return x.toString(); };

const log = (m: string) => console.log(m);
const t0 = Date.now();
const checks: [string, boolean, string][] = [];
const check = (name: string, ok: boolean, detail = "") => { checks.push([name, ok, detail]); log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };

const admin = new pg.Client({ connectionString: withDb(ownerUrl, "postgres") });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS ${drillDb} WITH (FORCE)`);
await admin.query(`CREATE DATABASE ${drillDb}`);
log(`created scratch database ${drillDb}`);

const dir = join(tmpdir(), `leaveby-drill-${Date.now()}`);
mkdirSync(dir, { recursive: true });
try {
  // 1. schema from migrations on the EMPTY scratch database
  const m = spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/migrate.ts"], {
    env: { ...process.env, DATABASE_OWNER_URL: withDb(ownerUrl, drillDb), DATABASE_APP_URL: appUrl }, encoding: "utf8",
  });
  check("schema rebuilt from migrations on an empty database", m.status === 0, (m.stdout.match(/applied /g) ?? []).length + " migrations applied");
  if (m.status !== 0) { log(m.stdout + m.stderr); throw new Error("migration failed"); }

  const source = new pg.Client({ connectionString: ownerUrl });
  const target = new pg.Client({ connectionString: withDb(ownerUrl, drillDb) });
  source.on("error", () => {}); target.on("error", () => {});
  await source.connect(); await target.connect();

  const tables = (await source.query(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname NOT IN ('schema_migrations') ORDER BY 1`,
  )).rows.map((r) => r.name as string);

  // 2. export every table (as JSON lines) and 3. restore into the scratch database with triggers disabled
  let bytes = 0, rowsTotal = 0;
  await target.query("BEGIN");
  await target.query("SET LOCAL session_replication_role = replica");    // no triggers (webhook queue) and no FK ordering problems during load
  // migrations seed reference data (plans, templates); the restore replaces everything with the backed-up state
  await target.query(`TRUNCATE ${tables.map((t) => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE`);
  for (const t of tables) {
    const rows = (await source.query(`SELECT row_to_json(x) AS j FROM "${t}" x`)).rows.map((r) => r.j);
    const file = join(dir, `${t}.json`);
    writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n"));
    bytes += statSync(file).size;
    for (let i = 0; i < rows.length; i += 500) {
      await target.query(`INSERT INTO "${t}" SELECT * FROM jsonb_populate_recordset(null::"${t}", $1::jsonb)`, [JSON.stringify(rows.slice(i, i + 500))]);
    }
    rowsTotal += rows.length;
  }
  // sequences
  const seqs = (await target.query(
    `SELECT c.relname AS t, a.attname AS col, pg_get_serial_sequence('public.' || quote_ident(c.relname), a.attname) AS seq
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND pg_get_serial_sequence('public.' || quote_ident(c.relname), a.attname) IS NOT NULL`,
  )).rows;
  for (const s of seqs) await target.query(`SELECT setval('${s.seq}', COALESCE((SELECT max("${s.col}") FROM "${s.t}"), 0) + 1, false)`);
  await target.query("COMMIT");
  log(`exported and restored ${tables.length} tables, ${rowsTotal} rows, ${(bytes / 1024).toFixed(0)} KiB`);

  // 4. verification
  let mismatches = 0;
  for (const t of tables) {
    const a = (await source.query(`SELECT count(*)::int n FROM "${t}"`)).rows[0].n, b = (await target.query(`SELECT count(*)::int n FROM "${t}"`)).rows[0].n;
    if (a !== b) { mismatches++; log(`  count mismatch ${t}: ${a} vs ${b}`); }
  }
  check("row counts identical in every table", mismatches === 0, `${tables.length} tables`);

  // content equality (hash of each table's rows in a canonical order) for the tables that matter most
  const crit = ["users", "organisations", "memberships", "subscriptions", "invoices", "payments", "commute_profiles", "routines", "routine_tasks", "audit_logs", "api_keys"];
  let hashBad = 0;
  for (const t of crit.filter((c) => tables.includes(c))) {
    const q = `SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM "${t}" x`;
    if ((await source.query(q)).rows[0].h !== (await target.query(q)).rows[0].h) { hashBad++; log(`  content differs: ${t}`); }
  }
  check("row CONTENT identical in critical tables", hashBad === 0, crit.join(", "));

  // foreign keys: every constraint is satisfied after the load (no orphans)
  const fks = (await target.query(
    `SELECT conrelid::regclass::text AS child, confrelid::regclass::text AS parent, conname,
            (SELECT string_agg(quote_ident(a.attname), ',' ORDER BY k.ord) FROM unnest(conkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = conrelid AND a.attnum = k.attnum) AS ccols,
            (SELECT string_agg(quote_ident(a.attname), ',' ORDER BY k.ord) FROM unnest(confkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = confrelid AND a.attnum = k.attnum) AS pcols
       FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace`,
  )).rows;
  let orphans = 0;
  for (const f of fks) {
    const r = await target.query(`SELECT count(*)::int n FROM ${f.child} c WHERE (${f.ccols}) IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${f.parent} p WHERE (${f.pcols}) = (${f.ccols.split(",").map((c: string) => "c." + c).join(",")}))`);
    if (r.rows[0].n > 0) { orphans += r.rows[0].n; log(`  orphans in ${f.child} (${f.conname}): ${r.rows[0].n}`); }
  }
  check("no orphaned rows (all foreign keys satisfied)", orphans === 0, `${fks.length} constraints`);

  // security posture of the restored database
  const noRls = (await target.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity AND c.relname <> 'schema_migrations'`)).rows;
  check("row-level security enabled on every restored table", noRls.length === 0, noRls.map((r) => r.relname).join(","));
  const role = (await target.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1", [new URL(appUrl).username])).rows[0];
  check("application role is not superuser and cannot bypass RLS", role && !role.rolsuper && !role.rolbypassrls);

  // isolation actually works on the RESTORED data, as the real application role
  const app = new pg.Client({ connectionString: withDb(appUrl, drillDb) });
  await app.connect();
  const orgs = (await source.query("SELECT organisation_id AS id FROM memberships WHERE role = 'company_admin' AND status = 'active' GROUP BY 1 HAVING count(*) >= 1 ORDER BY 1 LIMIT 2")).rows;
  if (orgs.length === 2) {
    const [a, b] = [orgs[0].id as string, orgs[1].id as string];
    const adminOf = async (org: string) => (await source.query("SELECT user_id FROM memberships WHERE organisation_id = $1 AND role = 'company_admin' AND status = 'active' LIMIT 1", [org])).rows[0].user_id as string;
    await app.query("BEGIN");
    await app.query("SELECT set_config('app.current_user', $1, true), set_config('app.current_org', $2, true), set_config('app.org_role', 'company_admin', true)", [await adminOf(a), a]);
    const own = (await app.query("SELECT count(*)::int n FROM memberships")).rows[0].n;
    const foreign = (await app.query("SELECT count(*)::int n FROM memberships WHERE organisation_id = $1", [b])).rows[0].n;
    const personal = (await app.query("SELECT (SELECT count(*) FROM commute_profiles) + (SELECT count(*) FROM routine_tasks) AS n")).rows[0].n;
    await app.query("ROLLBACK");
    check("tenant isolation holds on restored data (admin of A sees A only, no personal tables)", own > 0 && foreign === 0 && Number(personal) === 0, `own=${own} foreign=${foreign} personal=${personal}`);
    const bare = (await app.query("SELECT count(*)::int n FROM memberships")).rows[0].n;
    check("no tenant context => no rows", bare === 0);
  } else check("tenant isolation holds on restored data", false, "need at least two organisations with admins in the source database");
  await app.end(); await source.end(); await target.end();
} catch (e) {
  check("drill ran to completion", false, (e as Error).message);
} finally {
  rmSync(dir, { recursive: true, force: true });
  await admin.query(`DROP DATABASE IF EXISTS ${drillDb} WITH (FORCE)`);
  await admin.end();
}
const failed = checks.filter((c) => !c[1]).length;
log(`\n${failed === 0 ? "DRILL PASSED" : "DRILL FAILED"} in ${((Date.now() - t0) / 1000).toFixed(1)} s (${checks.length - failed}/${checks.length} checks). Scratch database dropped; export files deleted.`);
process.exit(failed === 0 ? 0 : 1);
