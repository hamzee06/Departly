import { randomUUID } from "node:crypto";
import { z } from "zod";
import { writeAudit } from "../audit/audit";
import { withTenant } from "../tenancy/withTenant";

export const registerCompanySchema = z.object({
  name: z.string().trim().min(2).max(120),
  planKey: z.string().trim().min(1).max(50).default("business"),
  licenceLimit: z.number().int().min(1).max(100000).default(10),
  trialDays: z.number().int().min(0).max(90).default(14),
});

/**
 * Creates organisation + company_admin membership + trial subscription in one transaction.
 * The new organisation id is generated server-side and set as the tenant context BEFORE inserting,
 * so RLS only ever lets the caller create the tenant they are operating in.
 * Email domains are never auto-trusted: they are not collected here.
 */
export async function registerCompany(userId: string, input: unknown): Promise<{ organisationId: string }> {
  const data = registerCompanySchema.parse(input);
  const organisationId = randomUUID();
  // Server-side creation path: the caller founds a brand-new tenant, so it acts as its first admin.
  await withTenant({ userId, organisationId, orgRole: "company_admin" }, async (tx) => {
    const plan = await tx.query("SELECT id FROM subscription_plans WHERE key = $1 AND is_active", [data.planKey]);
    if (!plan.rows[0]) throw new Error(`Unknown or inactive plan: ${data.planKey}`);
    await tx.query("INSERT INTO organisations (id, name) VALUES ($1,$2)", [organisationId, data.name]);
    await tx.query("INSERT INTO memberships (organisation_id, user_id, role) VALUES ($1,$2,'company_admin')", [organisationId, userId]);
    await tx.query(
      `INSERT INTO subscriptions (organisation_id, plan_id, status, licence_limit, trial_ends_at)
       VALUES ($1,$2,'trial',$3, now() + make_interval(days => $4))`,
      [organisationId, plan.rows[0].id, data.licenceLimit, data.trialDays],
    );
    await writeAudit(tx, { organisationId, actorUserId: userId, action: "organisation.created", targetType: "organisation", targetId: organisationId });
  });
  return { organisationId };
}
