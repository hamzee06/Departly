import { defineConfig } from "@playwright/test";

// Starts its OWN fresh production server (so the in-memory rate limiter starts empty each run)
// plus the local dev mail catcher. Requires the local dev database to be running (npm run db:dev)
// and `next build` to have been run (npm run build).
export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: "http://localhost:3101", trace: "retain-on-failure" },
  webServer: [
    { command: "npx next start -p 3101", url: "http://localhost:3101/login", reuseExistingServer: false, timeout: 60_000, env: { SMTP_HOST: "127.0.0.1", SMTP_PORT: "1025", SMTP_SECURE: "false", SMTP_FROM: "LeaveBy <no-reply@leaveby.local>", RATE_LIMIT_IP_SCALE: "20", INTEGRATION_ENCRYPTION_KEY: "0".repeat(8) + "a1b2c3d4".repeat(7) } },
    { command: "npx tsx scripts/dev-mail.ts", url: "http://localhost:8025", reuseExistingServer: true, timeout: 30_000 },
  ],
});
