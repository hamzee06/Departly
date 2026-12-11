import pg from "pg";

// DATE columns stay plain "YYYY-MM-DD" strings. By default node-pg builds a JS Date at LOCAL midnight, and converting that to UTC
// shifts the day on any server whose time zone is ahead of UTC (QA DEF-018). Calendar days must never depend on the server clock zone.
pg.types.setTypeParser(1082, (v: string) => v);

let appPool: pg.Pool | undefined;

/** Pool for the least-privilege app role. Subject to RLS. The owner URL must never be used here. */
export function getAppPool(): pg.Pool {
  if (!appPool) {
    const url = process.env.DATABASE_APP_URL;
    if (!url) throw new Error("DATABASE_APP_URL is not set");
    appPool = new pg.Pool({ connectionString: url, max: 10 });
  }
  return appPool;
}

export async function closeAppPool(): Promise<void> {
  await appPool?.end();
  appPool = undefined;
}
