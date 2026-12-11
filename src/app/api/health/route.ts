export const dynamic = "force-dynamic";

/** Liveness: the process is up and serving requests. Touches nothing else, so it is safe for frequent probes. */
export function GET() {
  return new Response(JSON.stringify({ status: "ok" }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
