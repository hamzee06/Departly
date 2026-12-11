import type { Metadata } from "next";
import Link from "next/link";
import { Field, Form } from "@/components/Form";
import { requireUser } from "@/lib/session";
import { getOnboarding, STEPS, TRANSPORT_MODES, type StepName } from "@/modules/onboarding/profile";
import { onboardingStepAction } from "./actions";

export const metadata: Metadata = { title: "Set up your commute" };
export const dynamic = "force-dynamic";

const TITLES: Record<StepName, string> = {
  home: "Where do you start from?", workplace: "Where do you work?", transport: "How do you travel?",
  schedule: "When do you need to arrive?", notifications: "How should we reach you?", finish: "You are all set",
};
const MODE_LABEL: Record<string, string> = { rail: "Train / rail", underground: "Underground / metro", bus: "Bus", tram: "Tram", walk: "Walking", cycle: "Cycling", car: "Car" };
const DAYS = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [7, "Sun"]] as const;

export default async function OnboardingPage({ searchParams }: { searchParams: Promise<{ step?: string }> }) {
  const user = await requireUser();
  const state = await getOnboarding(user.userId);
  const requested = Number(((await searchParams).step ?? state.step));
  // You can revisit completed steps and continue at the next one, but not skip ahead.
  const max = state.completed ? STEPS.length : Math.min(state.step, STEPS.length);
  const n = Number.isInteger(requested) ? Math.min(Math.max(requested, 1), max) : max;
  const step = STEPS[n - 1]!;
  const action = onboardingStepAction.bind(null, step);
  const { profile, prefs, organisation } = state;

  return (
    <main className="center-page" style={{ alignItems: "start" }}>
      <div className="card narrow stack" style={{ marginTop: 16 }}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <span className="brand">LEAVEBY</span>
          <span className="muted" aria-live="polite">Step {n} of {STEPS.length}</span>
        </div>
        <progress value={n} max={STEPS.length} aria-label="Progress" style={{ width: "100%" }} />
        <h1>{TITLES[step]}</h1>
        {organisation && n <= 2 && <p className="muted">{organisation.name} has already shared its office details, so you will not need to retype them.</p>}

        {step === "home" && (
          <Form action={action} submit="Continue">
            <Field label="Home address or postcode" name="homeAddress" defaultValue={profile.homeAddress ?? ""} autoComplete="street-address" required />
            <p className="muted" style={{ margin: 0 }}>Only you can see this. {organisation ? `${organisation.name} cannot see it.` : ""} Address lookup is not enabled yet, so it is stored exactly as you type it.</p>
          </Form>
        )}

        {step === "workplace" && (
          <Form action={action} submit="Continue">
            {organisation && organisation.offices.length > 0 ? (
              <label className="field"><span>Your office</span>
                <select name="officeId" defaultValue={profile.officeId ?? ""}>
                  <option value="">Somewhere else (enter address)</option>
                  {organisation.offices.map((o) => <option key={o.id} value={o.id}>{o.name} — {o.address}</option>)}
                </select></label>
            ) : null}
            <Field label={organisation && organisation.offices.length > 0 ? "Or another work address" : "Work address"} name="workAddress" defaultValue={profile.workAddress ?? ""} />
          </Form>
        )}

        {step === "transport" && (
          <Form action={action} submit="Continue">
            <fieldset style={{ border: "none", padding: 0, margin: 0 }}><legend className="muted">Pick all that apply</legend>
              <div className="stack" style={{ gap: 8, marginTop: 8 }}>{TRANSPORT_MODES.map((m) => (
                <label key={m} className="row" style={{ gap: 8, minHeight: 44 }}>
                  <input type="checkbox" name="modes" value={m} defaultChecked={profile.modes.includes(m)} style={{ width: 22, height: 22 }} />{MODE_LABEL[m]}
                </label>
              ))}</div>
            </fieldset>
          </Form>
        )}

        {step === "schedule" && (
          <Form action={action} submit="Continue">
            <fieldset style={{ border: "none", padding: 0, margin: 0 }}><legend className="muted">Working days</legend>
              <div className="row" style={{ marginTop: 8 }}>{DAYS.map(([d, label]) => (
                <label key={d} className="row" style={{ gap: 4 }}><input type="checkbox" name="workingDays" value={d} defaultChecked={profile.workingDays.includes(d)} />{label}</label>
              ))}</div>
            </fieldset>
            <Field label="Arrive by" name="arrivalTime" type="time" defaultValue={profile.arrivalTime ?? "09:00"} required />
            <Field label="Longest walk you are happy with (minutes)" name="maxWalkMinutes" type="number" min={0} max={120} defaultValue={profile.maxWalkMinutes} required />
            <Field label="Extra time to leave as a buffer (minutes)" name="bufferMinutes" type="number" min={0} max={120} defaultValue={profile.bufferMinutes} required />
          </Form>
        )}

        {step === "notifications" && (
          <Form action={action} submit="Continue">
            <label className="row" style={{ gap: 8 }}><input type="checkbox" name="inapp" defaultChecked={prefs.inapp} style={{ width: 22, height: 22 }} />In-app notifications</label>
            <label className="row" style={{ gap: 8 }}><input type="checkbox" name="email" defaultChecked={prefs.email} style={{ width: 22, height: 22 }} />Email</label>
            <label className="row" style={{ gap: 8 }}><input type="checkbox" name="whatsapp" defaultChecked={prefs.whatsapp} style={{ width: 22, height: 22 }} />WhatsApp</label>
            <Field label="WhatsApp number (if using WhatsApp)" name="whatsappNumber" type="tel" defaultValue={prefs.whatsappNumber ?? ""} placeholder="+447700900123" autoComplete="tel" />
            <label className="row" style={{ gap: 8, alignItems: "start" }}>
              <input type="checkbox" name="whatsappConsent" defaultChecked={prefs.whatsapp} style={{ width: 22, height: 22 }} />
              <span>I agree to receive LeaveBy messages on WhatsApp at this number. I can turn this off at any time.</span>
            </label>
            <p className="alert alert-warn" style={{ margin: 0 }}>WhatsApp sending is not connected yet. Your choice and consent are saved and will apply when it launches.</p>
            {organisation && (
              <label className="row" style={{ gap: 8, alignItems: "start" }}>
                <input type="checkbox" name="workplaceAlerts" defaultChecked={prefs.workplaceAlerts} style={{ width: 22, height: 22 }} />
                <span>Let {organisation.name} send me workplace disruption alerts. They never see your route.</span>
              </label>
            )}
          </Form>
        )}

        {step === "finish" && (
          <Form action={action} submit="Finish setup">
            <p>Your commute details are saved and private to you.</p>
            <p className="alert alert-warn" style={{ margin: 0 }}>
              Your first commute briefing and the morning routine coach are not available yet. Live transport data arrives in Phase 4 and the routine coach in Phase 5. Nothing is estimated until then.
            </p>
          </Form>
        )}

        {n > 1 && <Link href={`/app/onboarding?step=${n - 1}`}>Back</Link>}
      </div>
    </main>
  );
}
