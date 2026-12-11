import type { Metadata } from "next";
import Link from "next/link";
import { EmployeeShell } from "@/components/EmployeeShell";
import { StatusBadge } from "@/components/StatusBadge";
import { transportAdapter } from "@/lib/transport";
import { requireUser } from "@/lib/session";
import { getTodayPlan } from "@/modules/commute/service";
import { getCoachView } from "@/modules/routine/service";
import { getOnboarding } from "@/modules/onboarding/profile";
import { CATEGORY_LABEL } from "@/modules/transport/severity";
import { formatLocalTime } from "@/modules/transport/tz";

export const metadata: Metadata = { title: "Today" };
export const dynamic = "force-dynamic";

const DAY = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const ago = (d: Date | null, now: Date) => {
  if (!d) return null;
  const m = Math.max(Math.round((now.getTime() - d.getTime()) / 60_000), 0);
  return m < 1 ? "just now" : m === 1 ? "1 minute ago" : m < 120 ? `${m} minutes ago` : `${Math.round(m / 60)} hours ago`;
};

export default async function EmployeeHome({ searchParams }: { searchParams: Promise<{ welcome?: string }> }) {
  const user = await requireUser();
  const sp = await searchParams;
  const now = new Date();
  const [ob, plan, coach] = await Promise.all([getOnboarding(user.userId), getTodayPlan(user.userId, transportAdapter, now), getCoachView(user.userId, transportAdapter, now)]);
  const tz = "Europe/London";
  const r = plan.result;
  const t = (d: Date) => formatLocalTime(d, tz);

  return (
    <EmployeeShell user={user}>
      <h1>Hello, {user.fullName.split(" ")[0]}</h1>
      {sp.welcome && <p role="status" className="alert alert-ok">Setup complete. Your details are saved and only visible to you.</p>}

      {!ob.completed && (
        <div className="card stack">
          <h2>Finish setting up your commute</h2>
          <p className="muted" style={{ margin: 0 }}>It takes about two minutes. You are on step {Math.min(ob.step, 6)} of 6.</p>
          <div><Link className="btn btn-primary" href="/app/onboarding">Continue setup</Link></div>
        </div>
      )}

      {ob.completed && (
        <div className="card stack" aria-labelledby="today-h">
          <h2 id="today-h">Today&apos;s commute</h2>
          {plan.state === "not_configured" && <p className="muted" style={{ margin: 0 }}>{plan.message}</p>}
          {plan.state === "not_a_working_day" && <p className="muted" style={{ margin: 0 }}>{plan.message} Enjoy your day.</p>}
          {plan.state === "after_arrival" && <p className="muted" style={{ margin: 0 }}>{plan.message}</p>}
          {plan.state === "ready" && r && (
            <>
              {r.recommendedDeparture ? (
                <div className="row" style={{ alignItems: "baseline", gap: 16 }}>
                  <div>
                    <div className="muted" style={{ fontSize: ".85rem" }}>Leave by</div>
                    <div style={{ fontSize: "2.6rem", fontWeight: 800, letterSpacing: "-.03em", lineHeight: 1.1 }}>{t(r.recommendedDeparture)}</div>
                  </div>
                  <div className="stack" style={{ gap: 6 }}>
                    <StatusBadge status={r.status} />
                    {r.expectedArrival && <span>Arrive around <strong>{t(r.expectedArrival)}</strong> (needed by {plan.arrivalTime})</span>}
                  </div>
                </div>
              ) : (
                <div className="row"><StatusBadge status={r.status} /></div>
              )}
              {r.messages.map((m, i) => <p key={i} style={{ margin: 0 }}>{m}</p>)}
              {r.basis === "live_journey" && (
                <p className="muted" style={{ margin: 0 }}>
                  Live journey: {r.journeyMinutes} min{r.walkingMinutes ? `, ${r.walkingMinutes} min walking` : ""}{r.transfers ? `, ${r.transfers} change${r.transfers === 1 ? "" : "s"}` : ""}.
                </p>
              )}
              {r.alternatives.length > 0 && (
                <div>
                  <strong>Other options</strong>
                  <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                    {r.alternatives.map((a, i) => <li key={i}>Leave {t(a.departure)} → arrive {t(a.arrival)} ({a.minutes} min)</li>)}
                  </ul>
                </div>
              )}
              {plan.plannerNote && <p className="alert alert-warn">{plan.plannerNote}</p>}
              {r.notes.map((n, i) => <p key={i} className="muted" style={{ margin: 0, fontSize: ".9rem" }}>{n}</p>)}
            </>
          )}

          {plan.yourLines.length > 0 && (
            <div>
              <strong>Your lines right now</strong>
              <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                {plan.yourLines.map((l) => <li key={l.lineId}>{l.name}: {CATEGORY_LABEL[l.category]}</li>)}
              </ul>
            </div>
          )}
          <p className="muted" style={{ margin: 0, fontSize: ".85rem" }}>
            {plan.freshness === "unavailable" ? "Live transport status is not available yet." : `Transport status updated ${ago(plan.lastSuccessAt, now)}${plan.freshness === "stale" ? " (out of date)" : ""}.`}{" "}
            {plan.attribution}.
          </p>
          <div><Link className="btn" href="/app/commute">Change commute settings</Link></div>
        </div>
      )}

      {ob.completed && (
        <div className="card stack">
          <h2>Your setup</h2>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            <li>From: {ob.profile.homeAddress}</li>
            <li>To: {ob.organisation?.offices.find((o) => o.id === ob.profile.officeId)?.name ?? ob.profile.workAddress}</li>
            <li>Travel by: {ob.profile.modes.join(", ")}</li>
            <li>Arrive by {ob.profile.arrivalTime} on {ob.profile.workingDays.map((d) => DAY[d]).join(", ")}</li>
          </ul>
          <div><Link className="btn" href="/app/onboarding?step=1">Edit</Link></div>
        </div>
      )}

      <div className="card">
        <h2>Your membership</h2>
        {user.memberships.length === 0 ? (
          <>
            <p className="muted">You are using LeaveBy as an individual.</p>
            <Link className="btn" href="/register-company">Register a company instead</Link>
          </>
        ) : (
          <ul>{user.memberships.map((m) => <li key={m.organisationId}>{m.organisationName} <span className="badge">{m.role === "company_admin" ? "Admin" : "Employee"}</span></li>)}</ul>
        )}
        <p className="muted">Your organisation can see your account and licence status only. Your home address, routes, journeys and routine stay private to you.</p>
      </div>

      {coach.state !== "not_enabled" && (
        <div className="card stack">
          <h2>Morning routine</h2>
          {coach.state === "ready" && coach.routineStart && coach.session ? (
            <p style={{ margin: 0 }}>
              {coach.session.status === "planned" ? <>Start by <strong>{t(coach.routineStart)}</strong> to leave on time.</> : coach.session.status === "active" ? "Your routine is in progress." : coach.session.status === "ready" ? "Your routine is done. Time to head out." : "Your routine is complete for today."}
            </p>
          ) : <p className="muted" style={{ margin: 0 }}>{coach.state === "no_routine" ? "Build a routine and LeaveBy will tell you when to start each morning." : coach.message}</p>}
          <div className="row"><Link className="btn btn-primary" href={coach.state === "ready" ? "/app/routine/go" : "/app/routine"}>{coach.state === "ready" ? "Open the coach" : "Set up my routine"}</Link><Link className="btn" href="/app/routine">My routine</Link></div>
        </div>
      )}
    </EmployeeShell>
  );
}
