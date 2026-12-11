import { SYSTEM_USER_ID } from "../audit/audit";
import { getAppPool } from "../../db/pool";
import { withTenant, type TenantContext } from "../tenancy/withTenant";
import { reportError } from "./logger";

const sys: TenantContext = { userId: SYSTEM_USER_ID, organisationId: null, orgRole: "system" };
const LOCK_KEY = 7_070_707;

export interface Step { name: string; run: () => Promise<unknown> }
export interface StepResult { name: string; ok: boolean; ms: number; error?: string; value?: unknown }

async function beat(name: string, started: Date, finished: Date, ok: boolean, error: string | null) {
  try {
    await withTenant(sys, (tx) => tx.query("SELECT worker_heartbeat($1,$2,$3,$4,$5,$6)", [name, started, finished, ok, error, Math.max(finished.getTime() - started.getTime(), 0)]));
  } catch { /* heartbeat is best-effort; the step result is still returned */ }
}

/**
 * Runs every step in order. A failing step is recorded (heartbeat + error report) and the NEXT steps still run, so e.g. a
 * transport outage never stops notification or webhook delivery. Only one worker ticks at a time across all instances
 * (Postgres advisory lock): a second concurrent worker returns { skipped: true } immediately.
 */
export async function runSteps(steps: Step[]): Promise<{ skipped: boolean; results: StepResult[] }> {
  const lockClient = await getAppPool().connect();
  try {
    const got = (await lockClient.query("SELECT pg_try_advisory_lock($1) AS g", [LOCK_KEY])).rows[0].g as boolean;
    if (!got) return { skipped: true, results: [] };
    const results: StepResult[] = [];
    for (const s of steps) {
      const started = new Date();
      try {
        const value = await s.run();
        const finished = new Date();
        await beat(s.name, started, finished, true, null);
        results.push({ name: s.name, ok: true, ms: finished.getTime() - started.getTime(), value });
      } catch (e) {
        const finished = new Date();
        await reportError(e, { where: `worker:${s.name}` });
        await beat(s.name, started, finished, false, (e as Error).message);
        results.push({ name: s.name, ok: false, ms: finished.getTime() - started.getTime(), error: (e as Error).message });
      }
    }
    return { skipped: false, results };
  } finally {
    await lockClient.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
    lockClient.release();
  }
}

export interface WorkerStepStatus { step: string; lastOkAt: Date | null; lastFinished: Date | null; lastError: string | null; lastDurationMs: number | null; consecutiveFailures: number }

export async function getWorkerStatus(ctx: TenantContext = sys): Promise<WorkerStepStatus[]> {
  return withTenant(ctx, async (tx) => (await tx.query("SELECT * FROM worker_status()")).rows.map((r) => ({
    step: r.step, lastOkAt: r.last_ok_at, lastFinished: r.last_finished, lastError: r.last_error, lastDurationMs: r.last_duration_ms, consecutiveFailures: r.consecutive_failures,
  })));
}

/** "ok" when every step succeeded within maxAgeMs; "stale" when any has not; "unknown" when the worker never ran. */
export function workerHealth(steps: WorkerStepStatus[], now: Date, maxAgeMs = 10 * 60_000): "ok" | "stale" | "unknown" {
  if (steps.length === 0) return "unknown";
  return steps.every((s) => s.lastOkAt && now.getTime() - new Date(s.lastOkAt).getTime() <= maxAgeMs) ? "ok" : "stale";
}

export async function purgeRateLimits(now = new Date()): Promise<number> {
  return withTenant(sys, async (tx) => (await tx.query("SELECT rate_limit_purge($1) AS n", [now])).rows[0].n as number);
}
