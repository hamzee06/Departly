// Background worker tick: poll transport -> alert affected people -> briefings/coach -> deliver messages and webhooks -> housekeeping.
// Each step is isolated (one failing never blocks the rest), records a heartbeat, and only one worker ticks at a time (advisory lock).
//   npm run worker:tick            one pass (cron-friendly)
//   npm run worker                 loop every 60 s (override with WORKER_INTERVAL_SECONDS)
// Every step is idempotent, so overlapping or repeated ticks are safe. Run exactly one worker process (more are harmless: the advisory lock makes extras skip). See docs/DEPLOYMENT.md.
import { existsSync, readFileSync } from "node:fs";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const { closeAppPool } = await import("../src/db/pool");
const { pollTransport } = await import("../src/modules/transport/poller");
const { createTflAdapter } = await import("../src/modules/transport/tfl");
const { fanOutIncidentEvents } = await import("../src/modules/notifications/incidents");
const { runBriefings } = await import("../src/modules/notifications/briefings");
const { runCoachNotifications } = await import("../src/modules/routine/notifications");
const { deliverWebhooks, purgeOldDeliveries } = await import("../src/modules/integrations/webhooks");
const { deliverQueued } = await import("../src/modules/notifications/queue");
const { sendViaSmtp, smtpConfigFromEnv } = await import("../src/modules/notifications/smtp");

const appUrl = process.env.APP_URL ?? "http://localhost:3000";
const adapter = createTflAdapter();

async function sendEmail(to: { email: string; name: string }, subject: string, text: string) {
  const cfg = smtpConfigFromEnv();
  if (cfg) return sendViaSmtp(cfg, { to: to.email, subject, text });
  if (process.env.NODE_ENV === "production") throw new Error("SMTP is not configured; refusing to send.");
  console.log(`[dev email - SMTP not configured] to=${to.email} subject=${subject}`);
}

export async function tick(now = new Date()) {
  const poll: { events: Awaited<ReturnType<typeof pollTransport>>["events"] } = { events: [] };
  const { runSteps, purgeRateLimits } = await import("../src/modules/ops/worker");
  const r = await runSteps([
    { name: "transport_poll", run: async () => { const p = await pollTransport(adapter, now); poll.events = p.events; return { ok: p.ok, error: p.errorCode ?? null, lines: p.linesSeen }; } },
    { name: "incident_alerts", run: () => fanOutIncidentEvents(poll.events, now, appUrl) },
    { name: "briefings", run: () => runBriefings(adapter, now, appUrl) },
    { name: "routine_coach", run: () => runCoachNotifications(adapter, now, appUrl) },
    { name: "notification_delivery", run: () => deliverQueued({ sendEmail, emailFooter: `You receive this email because you turned on email notifications in LeaveBy. Change this any time: ${appUrl}/app/onboarding?step=5` }, now) },
    { name: "webhook_delivery", run: () => deliverWebhooks(now) },
    { name: "housekeeping", run: async () => ({ webhooksPurged: await purgeOldDeliveries(now), rateLimitsPurged: await purgeRateLimits(now) }) },
  ]);
  return { at: now.toISOString(), skipped: r.skipped, steps: Object.fromEntries(r.results.map((x) => [x.name, x.ok ? x.value : { error: x.error }])) };
}

const loop = process.argv.includes("--loop");
const every = Math.max(15, Number(process.env.WORKER_INTERVAL_SECONDS) || 60) * 1000;
let stop = false;
process.on("SIGINT", () => { stop = true; });
do {
  try { console.log(JSON.stringify(await tick())); } catch (e) { console.error("tick failed:", (e as Error).message); if (!loop) process.exitCode = 1; }
  if (loop && !stop) await new Promise((r) => setTimeout(r, every));
} while (loop && !stop);
await closeAppPool();
