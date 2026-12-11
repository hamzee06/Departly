import type { Metadata } from "next";
import Link from "next/link";
import { ConfirmButton } from "@/components/ConfirmButton";
import { EmployeeShell } from "@/components/EmployeeShell";
import { Flash } from "@/components/Flash";
import { requireUser } from "@/lib/session";
import { transportAdapter } from "@/lib/transport";
import { coachEnabled, getCoachView, getRoutine, getSettings, getSuggestions, listTemplates, MAX_TASKS, NIGHT_BEFORE_ITEMS } from "@/modules/routine/service";
import { formatLocalTime } from "@/modules/transport/tz";
import { routineAction } from "./actions";

export const metadata: Metadata = { title: "My routine" };
export const dynamic = "force-dynamic";

function TaskFields({ t }: { t?: { name: string; minutes: number; optional: boolean; essential: boolean; reminder: boolean; notes: string | null } }) {
  return (
    <>
      <label className="field"><span>Activity</span><input name="name" defaultValue={t?.name} required maxLength={80} placeholder="e.g. Shower" /></label>
      <label className="field"><span>Minutes it takes</span><input name="minutes" type="number" min={1} max={180} defaultValue={t?.minutes ?? 10} required /></label>
      <fieldset style={{ border: "none", padding: 0, margin: 0 }}>
        <legend className="muted" style={{ fontSize: ".85rem" }}>Optional settings</legend>
        <label className="row" style={{ gap: 8, minHeight: 36 }}><input type="checkbox" name="optional" defaultChecked={t?.optional} style={{ width: 20, height: 20 }} />Can be skipped or postponed if I am running late</label>
        <label className="row" style={{ gap: 8, minHeight: 36 }}><input type="checkbox" name="essential" defaultChecked={t?.essential} style={{ width: 20, height: 20 }} />Essential (for example a safety check). LeaveBy will never suggest skipping it</label>
        <label className="row" style={{ gap: 8, minHeight: 36 }}><input type="checkbox" name="reminder" defaultChecked={t?.reminder} style={{ width: 20, height: 20 }} />Gentle alert when the time is up</label>
      </fieldset>
      <label className="field"><span>Notes (optional)</span><input name="notes" defaultValue={t?.notes ?? ""} maxLength={500} /></label>
    </>
  );
}

export default async function RoutinePage() {
  const user = await requireUser();
  if (!(await coachEnabled(user.userId))) {
    return (
      <EmployeeShell user={user}>
        <h1>My routine</h1>
        <div className="card"><h2>Not included in your plan</h2><p className="muted" style={{ margin: 0 }}>The morning routine coach is not part of your organisation&apos;s current plan. Ask your administrator about the Business plan.</p></div>
      </EmployeeShell>
    );
  }
  const now = new Date();
  const [routine, settings, suggestions, templates, view] = await Promise.all([
    getRoutine(user.userId), getSettings(user.userId), getSuggestions(user.userId), listTemplates(user.userId), getCoachView(user.userId, transportAdapter, now),
  ]);
  const tasks = routine?.tasks ?? [];
  const t = (d: Date) => formatLocalTime(d, "Europe/London");

  return (
    <EmployeeShell user={user}>
      <h1>My routine</h1>
      <Flash path="/app/routine" />
      <p className="muted">Everything here is private to you.</p>

      <div className="card stack">
        <h2>Today</h2>
        {view.state === "ready" && view.routineStart && view.leaveAt ? (
          <>
            <p style={{ margin: 0 }}>Start by <strong style={{ fontSize: "1.4rem" }}>{t(view.routineStart)}</strong> to leave by {t(view.leaveAt)} and arrive by {t(view.arriveBy!)}.</p>
            <p className="muted" style={{ margin: 0 }}>This start time moves automatically if your journey changes. Your arrival time never does.</p>
            <div className="row"><Link className="btn btn-primary" href="/app/routine/go">Open the coach</Link><Link className="btn" href="/app/routine/report">Weekly report</Link></div>
          </>
        ) : <p className="muted" style={{ margin: 0 }}>{view.message ?? "Set up your commute and routine to see today's plan."}</p>}
      </div>

      <div className="card stack">
        <h2>Your activities ({tasks.length}) · {routine?.totalMinutes ?? 0} min</h2>
        {tasks.length === 0 ? <p className="empty">No activities yet. Add one below or start from a template.</p> : (
          <ol style={{ listStyle: "none", margin: 0, padding: 0 }} className="stack">
            {tasks.map((x, i) => (
              <li key={x.id} className="card" style={{ background: "var(--bg)" }}>
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <div>
                    <strong>{i + 1}. {x.name}</strong> <span className="muted">· {x.minutes} min</span>{" "}
                    {x.optional && <span className="badge">Optional</span>} {x.essential && <span className="badge">Essential</span>} {x.reminder && <span className="badge">Alert</span>}
                    {x.notes && <div className="muted" style={{ fontSize: ".9rem" }}>{x.notes}</div>}
                  </div>
                  <div className="row" style={{ gap: 4 }}>
                    <form action={routineAction}><input type="hidden" name="id" value={x.id} /><input type="hidden" name="intent" value="up" /><button className="btn" disabled={i === 0} aria-label={`Move ${x.name} up`}>↑</button></form>
                    <form action={routineAction}><input type="hidden" name="id" value={x.id} /><input type="hidden" name="intent" value="down" /><button className="btn" disabled={i === tasks.length - 1} aria-label={`Move ${x.name} down`}>↓</button></form>
                  </div>
                </div>
                <details style={{ marginTop: 8 }}>
                  <summary>Edit or remove</summary>
                  <form action={routineAction} className="stack" style={{ marginTop: 8 }}>
                    <input type="hidden" name="intent" value="update" /><input type="hidden" name="id" value={x.id} />
                    <TaskFields t={x} />
                    <div><button className="btn btn-primary">Save changes</button></div>
                  </form>
                  <form action={routineAction} style={{ marginTop: 8 }}><input type="hidden" name="intent" value="remove" /><input type="hidden" name="id" value={x.id} />
                    <ConfirmButton label={`Remove ${x.name}`} message={`Remove "${x.name}" from your routine?`} /></form>
                </details>
              </li>
            ))}
          </ol>
        )}
      </div>

      {tasks.length < MAX_TASKS && (
        <div className="card stack">
          <h2>Add an activity</h2>
          <form action={routineAction} className="stack"><input type="hidden" name="intent" value="add" /><TaskFields /><div><button className="btn btn-primary">Add activity</button></div></form>
        </div>
      )}

      <div className="card stack">
        <h2>Start from a template</h2>
        <form action={routineAction} className="row">
          <input type="hidden" name="intent" value="template" />
          <label className="field"><span>Template</span>
            <select name="template">{templates.map((x) => <option key={x.key} value={x.key}>{x.name} ({x.tasks.reduce((s, y) => s + y.minutes, 0)} min) — {x.description}</option>)}</select></label>
          <ConfirmButton label="Use template" message="This replaces your current list of activities with the template. Continue?" />
        </form>
      </div>

      <div className="card stack">
        <h2>Learn how long things really take</h2>
        <p className="muted" style={{ margin: 0 }}>If you agree, LeaveBy compares your planned times with how long activities actually took on your mornings and <strong>suggests</strong> more realistic times once it has at least 5 observations. It never changes your routine without your approval, and you can turn this off at any time.</p>
        <form action={routineAction} className="row">
          <input type="hidden" name="intent" value="learning" />
          <label className="row" style={{ gap: 8 }}><input type="checkbox" name="enabled" defaultChecked={settings.learningEnabled} style={{ width: 22, height: 22 }} />Yes, learn from my routine history</label>
          <button className="btn">Save</button>
        </form>
        {settings.learningEnabled && (suggestions.length === 0 ? <p className="muted" style={{ margin: 0 }}>No suggestions right now. Complete a few mornings and they will appear here.</p> : (
          <ul style={{ margin: 0, paddingLeft: 0, listStyle: "none" }} className="stack">
            {suggestions.map((s) => (
              <li key={s.taskId} className="card" style={{ background: "var(--bg)" }}>
                <p style={{ margin: 0 }}><strong>{s.name}</strong> usually takes about <strong>{s.suggestedMinutes} min</strong> (you planned {s.plannedMinutes}), based on your last {s.samples} mornings.</p>
                <div className="row" style={{ marginTop: 8 }}>
                  <form action={routineAction}><input type="hidden" name="intent" value="accept" /><input type="hidden" name="id" value={s.taskId} /><button className="btn btn-primary">Use {s.suggestedMinutes} min</button></form>
                  <form action={routineAction}><input type="hidden" name="intent" value="dismiss" /><input type="hidden" name="id" value={s.taskId} /><button className="btn">Keep {s.plannedMinutes} min</button></form>
                </div>
              </li>
            ))}
          </ul>
        ))}
      </div>

      <div className="card stack">
        <h2>Night-before reminders</h2>
        <form action={routineAction} className="stack">
          <input type="hidden" name="intent" value="night" />
          <label className="row" style={{ gap: 8 }}><input type="checkbox" name="enabled" defaultChecked={settings.nightBeforeEnabled} style={{ width: 22, height: 22 }} />Remind me the evening before a working day</label>
          <label className="field"><span>Remind me at</span><input name="time" type="time" defaultValue={settings.nightBeforeTime} required /></label>
          <fieldset style={{ border: "none", padding: 0, margin: 0 }}>
            <legend className="muted" style={{ fontSize: ".85rem" }}>What should the reminder mention?</legend>
            {Object.entries(NIGHT_BEFORE_ITEMS).map(([k, label]) => (
              <label key={k} className="row" style={{ gap: 8, minHeight: 36 }}><input type="checkbox" name="items" value={k} defaultChecked={settings.nightBeforeItems.includes(k as keyof typeof NIGHT_BEFORE_ITEMS)} style={{ width: 20, height: 20 }} />{label}</label>
            ))}
          </fieldset>
          <p className="muted" style={{ margin: 0, fontSize: ".85rem" }}>Weather is not included because no reliable weather source is connected.</p>
          <div><button className="btn btn-primary">Save reminders</button></div>
        </form>
      </div>
    </EmployeeShell>
  );
}
