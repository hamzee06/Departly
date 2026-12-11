// Small, dependency-free load test. Needs a running PRODUCTION build: `npm run build && npx next start -p 3102`
// and the local DB. It creates its own Enterprise company + API key, then measures latency and errors per endpoint.
//   npx tsx scripts/load-test.ts [baseUrl=http://localhost:3102] [seconds=10] [concurrency=20]
// Results depend entirely on the machine; they are a regression baseline, NOT a capacity promise.
import { existsSync, readFileSync } from "node:fs";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const base = process.argv[2] ?? "http://localhost:3102";
const seconds = Number(process.argv[3] ?? 10);
const concurrency = Number(process.argv[4] ?? 20);

const { registerUser } = await import("../src/modules/auth/auth");
const { registerCompany } = await import("../src/modules/organisations/registerCompany");
const { resolveTenant } = await import("../src/modules/tenancy/withTenant");
const { createApiKey } = await import("../src/modules/integrations/apiKeys");
const { closeAppPool } = await import("../src/db/pool");

const tag = Date.now();
const admin = (await registerUser({ email: `load-${tag}@example.test`, password: "correct horse battery staple", fullName: "Load" })).userId;
const org = (await registerCompany(admin, { name: `Load Co ${tag}`, planKey: "enterprise", licenceLimit: 50 })).organisationId;
const mkKey = async (name: string) => (await createApiKey((await resolveTenant(admin, org)).ctx, "company_admin", { name, scopes: ["roster:read", "reports:read"] })).key;
// one key per authenticated endpoint: each key has its own 120 requests/minute limit (which is the intended behaviour)
const key1 = await mkKey("load-roster"), key2 = await mkKey("load-report");
await closeAppPool();

interface Target { name: string; path: string; headers?: Record<string, string>; expect: number }
const targets: Target[] = [
  { name: "GET /api/health (no DB)", path: "/api/health", expect: 200 },
  { name: "GET /api/ready (DB ping)", path: "/api/ready", expect: 200 },
  { name: "GET /login (server-rendered page + CSP nonce)", path: "/login", expect: 200 },
  { name: "GET /api/v1/roster (API key auth + RLS query)", path: "/api/v1/roster", headers: { Authorization: `Bearer ${key1}` }, expect: 200 },
  { name: "GET /api/v1/reports/commute (aggregate SQL)", path: "/api/v1/reports/commute", headers: { Authorization: `Bearer ${key2}` }, expect: 200 },
];

const pct = (a: number[], p: number) => a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] ?? 0;
const rows: string[] = [];
// NOTE: each key allows 120 requests/minute, so authenticated rows show the first ~120 requests (the rest are correctly 429).
for (const t of targets) {
  const lat: number[] = [];
  let errors = 0, wrong = 0, limited = 0;
  const end = Date.now() + seconds * 1000;
  const worker = async () => {
    while (Date.now() < end) {
      const s = performance.now();
      try {
        const r = await fetch(base + t.path, { headers: t.headers });
        await r.arrayBuffer();
        if (r.status === 429) limited++;
        else if (r.status !== t.expect) wrong++;
        else lat.push(performance.now() - s);   // latency of SUCCESSFUL requests only (429s are fast and would flatter the numbers)
      } catch { errors++; }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  lat.sort((a, b) => a - b);
  rows.push(`| ${t.name} | ${(lat.length / seconds).toFixed(0)} | ${pct(lat, 50).toFixed(0)} | ${pct(lat, 95).toFixed(0)} | ${pct(lat, 99).toFixed(0)} | ${wrong + errors} | ${limited} |`);
}
console.log(`\nLoad test: ${seconds}s per endpoint, concurrency ${concurrency}, ${base}\n`);
console.log("| Endpoint | successful req/s | p50 ms | p95 ms | p99 ms | errors/unexpected | rate-limited (429) |\n|---|---|---|---|---|---|---|");
console.log(rows.join("\n"));
