// Dev helper: creates 3 throwaway users (company admin, plain user, super admin) and prints their session tokens
// as JSON so an HTTP smoke test can send them as cookies. Local dev DB only.
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";
import { login, registerUser } from "../src/modules/auth/auth";
import { registerCompany } from "../src/modules/organisations/registerCompany";
import { closeAppPool } from "../src/db/pool";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const host = new URL(process.env.DATABASE_OWNER_URL!).hostname;
if (!["localhost", "127.0.0.1"].includes(host)) throw new Error("Local dev only");

const PW = "correct horse battery staple";
const t = Date.now();
const mk = async (tag: string) => {
  const email = `${tag}-${t}@example.test`;
  const { userId } = await registerUser({ email, password: PW, fullName: `${tag} User` });
  const s = await login({ email, password: PW });
  return { userId, email, token: s.token };
};
const admin = await mk("smokeadmin");
const plain = await mk("smokeplain");
const sa = await mk("smokesuper");
const { organisationId } = await registerCompany(admin.userId, { name: `Smoke Co ${t}` });
const owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
await owner.connect();
await owner.query("UPDATE users SET platform_role='super_admin' WHERE id=$1", [sa.userId]);
await owner.end();
await closeAppPool();
console.log(JSON.stringify({ admin: admin.token, plain: plain.token, super: sa.token, organisationId }));
