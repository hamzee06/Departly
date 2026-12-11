import { getAppPool } from "@/db/pool";
import { getWorkerStatus, workerHealth } from "@/modules/ops/worker";

export const dynamic = "force-dynamic";

/**
 * Readiness: can this instance reach the database (503 if not)? The background worker is reported for information
 * only: a stopped worker must not take the website out of a load balancer. No names, counts or errors are exposed.
 */
export async function GET() {
  const h = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  try {
    await getAppPool().query("SELECT 1");
  } catch {
    return new Response(JSON.stringify({ ready: false, database: "down" }), { status: 503, headers: h });
  }
  let worker: "ok" | "stale" | "unknown" = "unknown";
  try { worker = workerHealth(await getWorkerStatus(), new Date()); } catch { /* informational only */ }
  return new Response(JSON.stringify({ ready: true, database: "up", worker }), { headers: h });
}
