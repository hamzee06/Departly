import "server-only";
import { createTflAdapter } from "@/modules/transport/tfl";

/**
 * Adapter for WEB requests: fails fast (4 s, no retries) so a TfL outage can never make a page hang. The background worker
 * has its own adapter with retries, because nobody is waiting on it. Reads TFL_APP_KEY from the environment (never sent to the browser).
 */
export const transportAdapter = createTflAdapter({ timeoutMs: 4_000, retries: 0 });
