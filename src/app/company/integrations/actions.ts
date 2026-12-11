"use server";
import { runAndRedirect, str, toState } from "@/lib/actionHelpers";
import { requireCompanyAdmin } from "@/lib/session";
import { createApiKey, revokeApiKey } from "@/modules/integrations/apiKeys";
import { createEndpoint, deleteEndpoint, queueTestEvent, rotateEndpointSecret, setEndpointActive } from "@/modules/integrations/webhooks";

export interface SecretState { error?: string; secret?: string; kind?: "API key" | "Signing secret"; name?: string }

/** The secret is returned to the browser exactly once, in this action's response. It cannot be read again. */
export async function createKeyAction(_: SecretState, fd: FormData): Promise<SecretState> {
  try {
    const { ctx, role } = await requireCompanyAdmin("org:integrations.manage");
    const days = Number(str(fd, "expiresInDays"));
    const r = await createApiKey(ctx, role, { name: str(fd, "name"), scopes: fd.getAll("scopes").map(String), expiresInDays: days > 0 ? days : null });
    return { secret: r.key, kind: "API key", name: str(fd, "name") };
  } catch (e) { return { error: toState(e).error }; }
}

export async function createWebhookAction(_: SecretState, fd: FormData): Promise<SecretState> {
  try {
    const { ctx, role } = await requireCompanyAdmin("org:integrations.manage");
    const r = await createEndpoint(ctx, role, { url: str(fd, "url"), description: str(fd, "description"), events: fd.getAll("events").map(String) });
    return { secret: r.secret, kind: "Signing secret", name: str(fd, "url") };
  } catch (e) { return { error: toState(e).error }; }
}

export async function rotateSecretAction(_: SecretState, fd: FormData): Promise<SecretState> {
  try {
    const { ctx, role } = await requireCompanyAdmin("org:integrations.manage");
    const r = await rotateEndpointSecret(ctx, role, str(fd, "id"));
    return { secret: r.secret, kind: "Signing secret", name: "the rotated endpoint" };
  } catch (e) { return { error: toState(e).error }; }
}

export async function integrationAction(fd: FormData): Promise<void> {
  await runAndRedirect("/company/integrations", async () => {
    const { ctx, role } = await requireCompanyAdmin("org:integrations.manage");
    const id = str(fd, "id");
    switch (str(fd, "intent")) {
      case "revoke_key": await revokeApiKey(ctx, role, id); return "API key revoked. It stops working immediately.";
      case "disable": await setEndpointActive(ctx, role, id, false); return "Webhook disabled.";
      case "enable": await setEndpointActive(ctx, role, id, true); return "Webhook enabled.";
      case "delete": await deleteEndpoint(ctx, role, id); return "Webhook deleted.";
      case "test": await queueTestEvent(ctx, role, id); return "Test event queued. It is sent within a minute by the background worker.";
      default: throw new Error("Unknown action");
    }
  });
}
