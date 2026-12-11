import { cookies } from "next/headers";
import { FLASH_COOKIE } from "@/lib/actionHelpers";

/** Shows the one-time result of the last action for THIS path. Text comes from a server-set cookie, never the URL. */
export async function Flash({ path }: { path: string }) {
  const raw = (await cookies()).get(FLASH_COOKIE)?.value;
  if (!raw) return null;
  try {
    const f = JSON.parse(decodeURIComponent(raw)) as { path: string; kind: "ok" | "error"; msg: string };
    if (f.path !== path || typeof f.msg !== "string") return null;
    return f.kind === "error"
      ? <p role="alert" className="alert alert-error">{f.msg}</p>
      : <p role="status" className="alert alert-ok">{f.msg}</p>;
  } catch {
    return null;
  }
}
