"use client";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { coachAction, reportAction } from "../actions";

export interface CoachTaskProps {
  id: string; name: string; minutes: number; extraMinutes: number; optional: boolean; essential: boolean; reminder: boolean;
  status: "pending" | "active" | "done" | "skipped"; skippedBy: string | null; paused: boolean; remainingSeconds: number; overtimeSeconds: number;
  plannedStart: string | null; plannedEnd: string | null;
}
export interface CoachProps {
  sessionId: string;
  status: "planned" | "active" | "ready" | "completed" | "abandoned";
  tasks: CoachTaskProps[];
  routineStart: string; leaveAt: string; arriveBy: string;
  percent: number; remainingMinutes: number; overtime: boolean;
  arrival: { label: string; tone: "ok" | "warn" | "err" | "neutral"; messages: string[] } | null;
  recovery: { plan: string; behindMinutes: number; messages: string[]; missed: string[]; skippable: { id: string; name: string; minutes: number }[] } | null;
  commute: { messages: string[]; notes: string[]; lines: string[]; attribution: string; freshness: string; plannerNote: string | null; updated: string | null };
  done: { leftAt: string | null; leftOnTime: boolean | null; estimatedArrival: string | null; reportedOnTime: boolean | null } | null;
  times: Record<string, string>; // pre-formatted local times keyed by ISO string
}

const mmss = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
const TONE = { ok: ["var(--ok-soft)", "var(--ok)"], warn: ["var(--warn-soft)", "var(--warn)"], err: ["var(--err-soft)", "var(--err)"], neutral: ["var(--brand-soft)", "var(--badge-ink)"] } as const;

function Hidden({ intent, taskId, minutes }: { intent: string; taskId?: string; minutes?: number }) {
  return (<><input type="hidden" name="intent" value={intent} />{taskId && <input type="hidden" name="taskId" value={taskId} />}{minutes && <input type="hidden" name="minutes" value={minutes} />}</>);
}
const bigBtn: React.CSSProperties = { minHeight: 64, fontSize: "1.2rem", width: "100%" };

export function CoachPanel(p: CoachProps) {
  const router = useRouter();
  const t = (iso: string) => p.times[iso] ?? "";
  const active = p.tasks.find((x) => x.status === "active") ?? null;
  const pending = p.tasks.filter((x) => x.status === "pending");
  const next = pending[0] ?? null;

  // ---- live countdown, driven by the server's numbers, ticking locally each second ----
  const [tick, setTick] = useState(0);
  const mountedAt = useRef(Date.now());
  useEffect(() => { mountedAt.current = Date.now(); setTick(0); }, [p.tasks, p.status]);
  useEffect(() => {
    if (!active || active.paused) return;
    const id = setInterval(() => setTick(Math.floor((Date.now() - mountedAt.current) / 1000)), 1000);
    return () => clearInterval(id);
  }, [active?.id, active?.paused]); // eslint-disable-line react-hooks/exhaustive-deps
  const elapsed = active && !active.paused ? tick : 0;
  const net = active ? active.remainingSeconds - elapsed + active.overtimeSeconds * -1 : 0; // negative = overtime
  const remaining = Math.max(net, 0), over = Math.max(-net, 0);
  const timesUp = !!active && net <= 0;

  // gentle alert once when the time is up (only for activities with the alert switched on); vibration only where supported
  const alerted = useRef<string | null>(null);
  useEffect(() => {
    if (active && timesUp && active.reminder && alerted.current !== active.id) {
      alerted.current = active.id;
      try { navigator.vibrate?.([200, 100, 200]); } catch { /* not supported */ }
    }
  }, [timesUp, active]);

  // keep the plan and commute status fresh without a manual reload
  useEffect(() => {
    if (!["planned", "active", "ready"].includes(p.status)) return;
    const id = setInterval(() => router.refresh(), 60_000);
    return () => clearInterval(id);
  }, [p.status, router]);

  const tone = p.arrival ? TONE[p.arrival.tone] : TONE.neutral;

  return (
    <div className="stack" style={{ gap: 16 }}>
      {/* headline: the two times that matter */}
      <div className="card stack" style={{ gap: 8 }}>
        <div className="row" style={{ justifyContent: "space-between", alignItems: "end" }}>
          <div><div className="muted" style={{ fontSize: ".85rem" }}>Leave by</div><div style={{ fontSize: "2.4rem", fontWeight: 800, lineHeight: 1.1 }}>{t(p.leaveAt)}</div></div>
          <div style={{ textAlign: "right" }}><div className="muted" style={{ fontSize: ".85rem" }}>Arrive by</div><div style={{ fontSize: "1.6rem", fontWeight: 700 }}>{t(p.arriveBy)}</div></div>
        </div>
        {p.arrival && (
          <div className="stack" style={{ gap: 4 }}>
            <span className="badge" style={{ background: tone[0], color: tone[1], fontSize: ".95rem", padding: ".25rem .8rem", width: "fit-content" }}>{p.arrival.label}</span>
            {p.arrival.messages.map((m, i) => <p key={i} style={{ margin: 0 }}>{m}</p>)}
          </div>
        )}
        <div role="progressbar" aria-label="Routine progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={p.percent} style={{ background: "var(--brand-soft)", borderRadius: 8, height: 12 }}>
          <div style={{ width: `${p.percent}%`, background: "var(--brand)", height: 12, borderRadius: 8 }} />
        </div>
        <div className="muted" style={{ fontSize: ".9rem" }}>{p.percent}% done · about {p.remainingMinutes} min of activities left</div>
      </div>

      {/* before starting */}
      {p.status === "planned" && (
        <div className="card stack">
          <h2 style={{ margin: 0 }}>Ready when you are</h2>
          <p style={{ margin: 0 }}>Your routine should start around <strong>{t(p.routineStart)}</strong>. {p.recovery && p.recovery.behindMinutes > 0 ? "That time has passed, and that is okay. Let's adjust your morning." : "Starting on time keeps you comfortably on track."}</p>
          <form action={coachAction}><Hidden intent="start" /><button className="btn btn-primary" style={bigBtn}>Start my routine</button></form>
          <ol style={{ margin: 0, paddingLeft: 20 }}>{p.tasks.map((x) => <li key={x.id}>{x.name} <span className="muted">· {x.minutes} min{x.optional ? " · optional" : ""}{x.essential ? " · essential" : ""}</span></li>)}</ol>
        </div>
      )}

      {/* the current step */}
      {p.status === "active" && active && (
        <div className="card stack" style={{ gap: 12, borderColor: "var(--brand)" }} aria-live="polite">
          <div className="muted" style={{ fontSize: ".9rem" }}>Step {p.tasks.findIndex((x) => x.id === active.id) + 1} of {p.tasks.length}{active.optional ? " · optional" : ""}{active.essential ? " · essential" : ""}</div>
          <h2 style={{ margin: 0, fontSize: "2rem", lineHeight: 1.15 }}>{active.name}</h2>
          <div role="timer" aria-live="off" style={{ fontSize: "4.2rem", fontWeight: 800, fontVariantNumeric: "tabular-nums", lineHeight: 1 }}>
            {timesUp ? `+${mmss(over)}` : mmss(remaining)}
          </div>
          <div className="muted">{active.paused ? "Paused. The clock is stopped." : timesUp ? "Time is up. Ready to move on? There is no rush if you need a little longer." : `of ${active.minutes + active.extraMinutes} minutes`}</div>
          {timesUp && !active.paused && <p role="status" className="alert alert-warn" style={{ margin: 0 }}>Time is up for this step.</p>}

          <form action={coachAction}><Hidden intent="complete" taskId={active.id} /><button className="btn btn-primary" style={bigBtn}>Done ✓</button></form>
          <div className="row" style={{ gap: 8 }}>
            {active.paused
              ? <form action={coachAction} style={{ flex: 1 }}><Hidden intent="resume" taskId={active.id} /><button className="btn" style={{ ...bigBtn, minHeight: 52 }}>Resume</button></form>
              : <form action={coachAction} style={{ flex: 1 }}><Hidden intent="pause" taskId={active.id} /><button className="btn" style={{ ...bigBtn, minHeight: 52 }}>Pause</button></form>}
            <form action={coachAction} style={{ flex: 1 }}><Hidden intent="extend" taskId={active.id} minutes={2} /><button className="btn" style={{ ...bigBtn, minHeight: 52 }}>+2 min</button></form>
            <form action={coachAction} style={{ flex: 1 }}><Hidden intent="extend" taskId={active.id} minutes={5} /><button className="btn" style={{ ...bigBtn, minHeight: 52 }}>+5 min</button></form>
          </div>
          <form action={coachAction} onSubmit={(e) => { if (active.essential && !window.confirm(`"${active.name}" is marked essential (for example a safety check). Skip it anyway?`)) e.preventDefault(); }}>
            <Hidden intent="skip" taskId={active.id} />
            {active.essential && <input type="hidden" name="confirmEssential" value="true" />}
            <button className="btn" style={{ minHeight: 48 }}>Skip this step</button>
          </form>
          {next && <p style={{ margin: 0 }}><span className="muted">Next:</span> <strong>{next.name}</strong> <span className="muted">· {next.minutes} min</span></p>}
          {!next && <p className="muted" style={{ margin: 0 }}>This is your last step.</p>}
        </div>
      )}

      {/* everything finished */}
      {p.status === "ready" && (
        <div className="card stack">
          <h2 style={{ margin: 0 }}>All done. Nicely done.</h2>
          <p style={{ margin: 0 }}>Check your keys and phone, then head out when you are ready. Recommended departure: <strong>{t(p.leaveAt)}</strong>.</p>
          <form action={coachAction}><Hidden intent="leave" /><button className="btn btn-primary" style={bigBtn}>I&apos;m leaving now</button></form>
        </div>
      )}

      {/* running late: calm, honest, nothing removed unless chosen */}
      {p.recovery && (p.status === "planned" || p.status === "active") && p.recovery.plan !== "on_track" && (
        <div className="card stack" role="region" aria-label="Adjusting your morning">
          <h2 style={{ margin: 0 }}>Let&apos;s adjust your morning</h2>
          {p.recovery.messages.map((m, i) => <p key={i} style={{ margin: 0 }}>{m}</p>)}
          {p.recovery.missed.length > 0 && <p className="muted" style={{ margin: 0 }}>Planned time has already passed for: {p.recovery.missed.join(", ")}. They are still in your routine.</p>}
          {p.recovery.skippable.length > 0 && (
            <form action={coachAction} className="stack" style={{ gap: 8 }}>
              <Hidden intent="skip_selected" />
              <fieldset style={{ border: "none", padding: 0, margin: 0 }}>
                <legend style={{ fontWeight: 600 }}>Optional activities you could skip or do later</legend>
                {p.recovery.skippable.map((s) => (
                  <label key={s.id} className="row" style={{ gap: 10, minHeight: 44 }}><input type="checkbox" name="taskIds" value={s.id} style={{ width: 22, height: 22 }} />{s.name} <span className="muted">({s.minutes} min)</span></label>
                ))}
              </fieldset>
              <button className="btn" style={{ minHeight: 52 }}>Skip the ones I ticked</button>
              <p className="muted" style={{ margin: 0, fontSize: ".9rem" }}>Nothing is skipped unless you tick it. Essential activities are never suggested.</p>
            </form>
          )}
        </div>
      )}

      {/* after leaving */}
      {p.status === "completed" && p.done && (
        <div className="card stack">
          <h2 style={{ margin: 0 }}>{p.done.leftOnTime ? "You left on time. Well done." : "You are on your way."}</h2>
          {p.done.leftAt && <p style={{ margin: 0 }}>You left at {t(p.done.leftAt)}.{p.done.estimatedArrival && <> Estimated arrival: <strong>{t(p.done.estimatedArrival)}</strong> <span className="muted">(an estimate, not a confirmed arrival)</span>.</>}</p>}
          {p.done.reportedOnTime === null ? (
            <form action={reportAction} className="row"><input type="hidden" name="intent" value="arrival" /><input type="hidden" name="sessionId" value={p.sessionId} />
              <span>When you arrive, how did it go?</span>
              <button className="btn" name="onTime" value="yes">I arrived on time</button>
              <button className="btn" name="onTime" value="no">I was late</button></form>
          ) : <p className="muted" style={{ margin: 0 }}>Thanks. Recorded as reported by you: {p.done.reportedOnTime ? "arrived on time" : "arrived late"}. You can correct it in your weekly report.</p>}
        </div>
      )}

      {/* the day's plan */}
      <div className="card">
        <h2>Your plan</h2>
        <ol style={{ margin: 0, paddingLeft: 20 }} className="stack">
          {p.tasks.map((x) => (
            <li key={x.id} style={{ opacity: x.status === "done" || x.status === "skipped" ? 0.65 : 1 }}>
              <strong>{x.name}</strong> <span className="muted">· {x.minutes + x.extraMinutes} min{x.plannedStart ? ` · ${t(x.plannedStart)}–${t(x.plannedEnd!)}` : ""}</span>{" "}
              {x.status === "done" && <span className="badge">Done</span>}{x.status === "active" && <span className="badge">Now</span>}
              {x.status === "skipped" && <span className="badge">Skipped{x.skippedBy === "recovery" ? " by your choice" : ""}</span>}
            </li>
          ))}
        </ol>
      </div>

      {/* live commute status */}
      <div className="card">
        <h2>Your commute</h2>
        {p.commute.messages.map((m, i) => <p key={i} style={{ margin: "0 0 4px" }}>{m}</p>)}
        {p.commute.lines.length > 0 && <p style={{ margin: "0 0 4px" }}>Right now: {p.commute.lines.join("; ")}.</p>}
        {p.commute.plannerNote && <p className="alert alert-warn">{p.commute.plannerNote}</p>}
        {p.commute.notes.map((n, i) => <p key={i} className="muted" style={{ margin: "0 0 4px", fontSize: ".9rem" }}>{n}</p>)}
        <p className="muted" style={{ margin: 0, fontSize: ".85rem" }}>{p.commute.freshness === "unavailable" ? "Live transport status is not available yet." : `Transport status updated ${p.commute.updated}${p.commute.freshness === "stale" ? " (out of date)" : ""}.`} {p.commute.attribution}.</p>
      </div>
    </div>
  );
}
