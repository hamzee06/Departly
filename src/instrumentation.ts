import type { Instrumentation } from "next";

/** Server-side errors from rendering, route handlers and server actions land here. Only the path (no query/headers/body) is passed on. */
export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  const { reportError } = await import("./modules/ops/logger");
  await reportError(err, { where: `${context.routeType}:${context.routePath}`, path: request.path });
};

export function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    process.on("unhandledRejection", async (r) => { const { reportError } = await import("./modules/ops/logger"); await reportError(r, { where: "unhandledRejection" }); });
  }
}
