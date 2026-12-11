// Local DEVELOPMENT Postgres without Docker (alternative to docker-compose). Data lives in ./.pgdata (gitignored).
// Uses the same owner credentials/port as .env.example. Never use for staging/production.
import { existsSync } from "node:fs";
import EmbeddedPostgres from "embedded-postgres";

const dir = ".pgdata";
const pg = new EmbeddedPostgres({
  databaseDir: dir,
  user: "leaveby_owner",
  password: "dev_owner_password_change_me",
  port: 54329,
  persistent: true,
  initdbFlags: ["--encoding=UTF8", "--locale=C"],
});
if (!existsSync(`${dir}/PG_VERSION`)) await pg.initialise();
await pg.start();
try {
  await pg.createDatabase("leaveby");
} catch {
  /* already exists */
}
console.log("dev postgres ready on localhost:54329 (Ctrl+C to stop)");
process.on("SIGINT", async () => {
  await pg.stop();
  process.exit(0);
});
setInterval(() => {}, 1 << 30);
