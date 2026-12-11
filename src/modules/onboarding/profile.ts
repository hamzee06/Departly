import { z } from "zod";
import { AppError } from "../errors";
import { resolveTenant, withTenant, type TenantContext } from "../tenancy/withTenant";

export const TRANSPORT_MODES = ["rail", "underground", "bus", "tram", "walk", "cycle", "car"] as const;
export const STEPS = ["home", "workplace", "transport", "schedule", "notifications", "finish"] as const;
export type StepName = (typeof STEPS)[number];

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour time, e.g. 09:00");

const schemas = {
  home: z.object({ homeAddress: z.string().trim().min(3, "Please enter your home address or postcode").max(300) }),
  workplace: z.object({
    officeId: z.string().uuid().optional(),
    workAddress: z.string().trim().min(3).max(300).optional(),
  }).refine((v) => v.officeId || v.workAddress, { message: "Choose your office or enter a work address" }),
  transport: z.object({
    modes: z.array(z.enum(TRANSPORT_MODES)).min(1, "Pick at least one way of travelling").max(TRANSPORT_MODES.length),
  }),
  schedule: z.object({
    workingDays: z.array(z.number().int().min(1).max(7)).min(1, "Pick at least one working day").max(7),
    arrivalTime: time,
    maxWalkMinutes: z.number().int().min(0).max(120),
    bufferMinutes: z.number().int().min(0).max(120),
  }),
  notifications: z.object({
    inapp: z.boolean(),
    email: z.boolean(),
    whatsapp: z.boolean(),
    whatsappNumber: z.string().trim().regex(/^\+[1-9]\d{7,14}$/, "Use international format, e.g. +447700900123").optional(),
    whatsappConsent: z.boolean(),
    workplaceAlerts: z.boolean(),
  }).refine((v) => !v.whatsapp || (v.whatsappNumber && v.whatsappConsent), {
    message: "To use WhatsApp, enter your number and confirm you agree to receive messages",
  }),
} as const;

export interface OnboardingState {
  step: number; // next step to complete (1-based index into STEPS)
  completed: boolean;
  profile: {
    homeAddress: string | null; officeId: string | null; workAddress: string | null; modes: string[];
    workingDays: number[]; arrivalTime: string | null; maxWalkMinutes: number; bufferMinutes: number;
  };
  prefs: { inapp: boolean; email: boolean; whatsapp: boolean; whatsappNumber: string | null; workplaceAlerts: boolean };
  organisation: { id: string; name: string; offices: { id: string; name: string; address: string; defaultArrivalTime: string | null; workingDays: number[] }[] } | null;
}

/** The user primary organisation (first active membership), verified in the database. Null for individual subscribers. */
export async function primaryTenant(userId: string): Promise<{ ctx: TenantContext; organisationName: string } | null> {
  const m = await withTenant({ userId, organisationId: null }, async (tx) =>
    (await tx.query(
      `SELECT m.organisation_id, o.name FROM memberships m JOIN organisations o ON o.id = m.organisation_id
       WHERE m.user_id = $1 AND m.status = 'active' AND o.status = 'active' ORDER BY m.created_at LIMIT 1`, [userId])).rows[0],
  );
  if (!m) return null;
  return { ctx: (await resolveTenant(userId, m.organisation_id)).ctx, organisationName: m.name };
}

export async function getOnboarding(userId: string): Promise<OnboardingState> {
  const t = await primaryTenant(userId);
  const ctx: TenantContext = t?.ctx ?? { userId, organisationId: null };
  return withTenant(ctx, async (tx) => {
    const p = (await tx.query("SELECT * FROM commute_profiles WHERE user_id = $1", [userId])).rows[0];
    const n = (await tx.query("SELECT * FROM notification_preferences WHERE user_id = $1", [userId])).rows[0];
    const offices = t
      ? (await tx.query("SELECT id, name, address, default_arrival_time, working_days FROM offices ORDER BY name")).rows
      : [];
    return {
      step: p?.onboarding_step ?? 1,
      completed: !!p?.onboarding_completed_at,
      profile: {
        homeAddress: p?.home_address ?? null, officeId: p?.office_id ?? null, workAddress: p?.work_address ?? null,
        modes: p?.transport_modes ?? [], workingDays: p?.working_days ?? [1, 2, 3, 4, 5],
        arrivalTime: p?.arrival_time ? String(p.arrival_time).slice(0, 5) : null,
        maxWalkMinutes: p?.max_walk_minutes ?? 15, bufferMinutes: p?.buffer_minutes ?? 10,
      },
      prefs: {
        inapp: n?.channel_inapp ?? true, email: n?.channel_email ?? true, whatsapp: n?.channel_whatsapp ?? false,
        whatsappNumber: n?.whatsapp_number ?? null, workplaceAlerts: n?.workplace_alerts ?? false,
      },
      organisation: t
        ? {
            id: t.ctx.organisationId!, name: t.organisationName,
            offices: offices.map((o) => ({
              id: o.id, name: o.name, address: o.address,
              defaultArrivalTime: o.default_arrival_time ? String(o.default_arrival_time).slice(0, 5) : null,
              workingDays: o.working_days,
            })),
          }
        : null,
    };
  });
}

/** Validates and stores ONE step. Everything lands in owner-only tables (RLS: user_id = current user). */
export async function saveStep(userId: string, step: StepName, input: unknown): Promise<void> {
  const t = await primaryTenant(userId);
  const ctx: TenantContext = t?.ctx ?? { userId, organisationId: null };
  const idx = STEPS.indexOf(step) + 1;

  await withTenant(ctx, async (tx) => {
    await tx.query(
      "INSERT INTO commute_profiles (user_id, organisation_id) VALUES ($1,$2) ON CONFLICT (user_id) DO NOTHING",
      [userId, ctx.organisationId],
    );
    const bump = `onboarding_step = GREATEST(onboarding_step, ${Math.min(idx + 1, STEPS.length)}), updated_at = now()`;

    if (step === "home") {
      const d = schemas.home.parse(input);
      await tx.query(`UPDATE commute_profiles SET home_address = $2, ${bump} WHERE user_id = $1`, [userId, d.homeAddress]);
    } else if (step === "workplace") {
      const d = schemas.workplace.parse(input);
      if (d.officeId) {
        // RLS limits offices to the user own organisation, so a foreign office id simply is not found.
        const o = await tx.query("SELECT default_arrival_time, working_days FROM offices WHERE id = $1", [d.officeId]);
        if (!o.rows[0]) throw new AppError("That office was not found.", 404);
        // Company defaults pre-fill the schedule so the employee does not retype what the company already provided.
        await tx.query(
          `UPDATE commute_profiles SET office_id = $2, work_address = NULL,
             arrival_time = COALESCE(arrival_time, $3), working_days = CASE WHEN onboarding_step <= 2 THEN $4 ELSE working_days END, ${bump}
           WHERE user_id = $1`,
          [userId, d.officeId, o.rows[0].default_arrival_time, o.rows[0].working_days],
        );
      } else {
        await tx.query(`UPDATE commute_profiles SET office_id = NULL, work_address = $2, ${bump} WHERE user_id = $1`, [userId, d.workAddress]);
      }
    } else if (step === "transport") {
      const d = schemas.transport.parse(input);
      await tx.query(`UPDATE commute_profiles SET transport_modes = $2, ${bump} WHERE user_id = $1`, [userId, d.modes]);
    } else if (step === "schedule") {
      const d = schemas.schedule.parse(input);
      await tx.query(
        `UPDATE commute_profiles SET working_days = $2, arrival_time = $3, max_walk_minutes = $4, buffer_minutes = $5, ${bump} WHERE user_id = $1`,
        [userId, [...new Set(d.workingDays)].sort(), d.arrivalTime, d.maxWalkMinutes, d.bufferMinutes],
      );
    } else if (step === "notifications") {
      const d = schemas.notifications.parse(input);
      const prev = (await tx.query("SELECT channel_whatsapp, workplace_alerts FROM notification_preferences WHERE user_id = $1", [userId])).rows[0];
      await tx.query(
        `INSERT INTO notification_preferences (user_id, channel_inapp, channel_email, channel_whatsapp, whatsapp_number, whatsapp_consent_at, workplace_alerts)
         VALUES ($1,$2,$3,$4,$5, CASE WHEN $4 THEN now() END, $6)
         ON CONFLICT (user_id) DO UPDATE SET channel_inapp = $2, channel_email = $3, channel_whatsapp = $4,
           whatsapp_number = CASE WHEN $4 THEN $5 ELSE NULL END,
           whatsapp_consent_at = CASE WHEN $4 THEN COALESCE(notification_preferences.whatsapp_consent_at, now()) ELSE NULL END,
           workplace_alerts = $6, updated_at = now()`,
        [userId, d.inapp, d.email, d.whatsapp, d.whatsapp ? d.whatsappNumber : null, d.workplaceAlerts],
      );
      // Append-only consent evidence: every change of WhatsApp or workplace-alert consent is recorded.
      const wasWa = !!prev?.channel_whatsapp, wasAlerts = !!prev?.workplace_alerts;
      const events: string[] = [];
      if (d.whatsapp && !wasWa) events.push("whatsapp_messages");
      if (!d.whatsapp && wasWa) events.push("whatsapp_messages_withdrawn");
      if (d.workplaceAlerts && !wasAlerts) events.push("workplace_alerts_opt_in");
      if (!d.workplaceAlerts && wasAlerts) events.push("workplace_alerts_opt_out");
      for (const kind of events) await tx.query("INSERT INTO consents (user_id, organisation_id, kind, version) VALUES ($1,$2,$3,'2026-12')", [userId, ctx.organisationId, kind]);
      await tx.query(`UPDATE commute_profiles SET ${bump} WHERE user_id = $1`, [userId]);
    } else {
      // finish: only when the essentials are present
      const p = (await tx.query("SELECT home_address, office_id, work_address, transport_modes, arrival_time FROM commute_profiles WHERE user_id = $1", [userId])).rows[0];
      const ready = p?.home_address && (p.office_id || p.work_address) && p.transport_modes?.length && p.arrival_time;
      if (!ready) throw new AppError("Please complete the earlier steps first.", 409);
      await tx.query("UPDATE commute_profiles SET onboarding_completed_at = COALESCE(onboarding_completed_at, now()), updated_at = now() WHERE user_id = $1", [userId]);
    }
  });
}

export const stepSchemas = schemas;
