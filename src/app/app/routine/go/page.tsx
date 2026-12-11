import type { Metadata } from "next";
import Link from "next/link";
import { EmployeeShell } from "@/components/EmployeeShell";
import { Flash } from "@/components/Flash";
import { requireUser } from "@/lib/session";
import { transportAdapter } from "@/lib/transport";
import { getCoachView } from "@/modules/routine/service";
import { CATEGORY_LABEL } from "@/modules/transport/severity";
import { formatLocalTime } from "@/modules/transport/tz";
import { CoachPanel, type CoachProps } from "./CoachPanel";

export const metadata: Metadata = { title: "Morning coach" };
export const dynamic = "force-dynamic";

const TZ = "Europe/London";
const STATUS: Record<string, { label: string; tone: "ok" | "warn" | "err" | "neutral" }> = {
  on_track: { label: "On track", tone: "ok" }, minor_delay: { label: "Minor delay", tone: "warn" }, at_risk: { label: "At risk", tone: "warn" },
  likely_late: { label: "Likely late", tone: "err" }, unknown: { label: "Arrival unknown", tone: "neutral" },
};

export default async function CoachPage() {
  const user = await requireUser();
  const now = new Date();
  const v = await getCoachView(user.userId, transportAdapter, now);

  if (v.state !== "ready" || !v.session || !v.leaveAt || !v.arriveBy || !v.routineStart || !v.progress) {
    return (
      <EmployeeShell user={user}>
        <h1>Morning coach</h1>
        <Flash path="/app/routine/go" />
        <div className="card stack">
          <p style={{ margin: 0 }}>{v.message}</p>
          <div className="row">
            {v.state === "no_routine" && <Link className="btn btn-primary" href="/app/routine">Build my routine</Link>}
            {v.state === "no_commute" && <Link className="btn btn-primary" href="/app/commute">Set up my commute</Link>}
            <Link className="btn" href="/app/routine">My routine</Link>
          </div>
        </div>
      </EmployeeShell>
    );
  }

  const times: Record<string, string> = {};
  const reg = (d: Date | null) => { if (d) times[d.toISOString()] = formatLocalTime(d, TZ); return d ? d.toISOString() : null; };
  const st = v.arrival ? (STATUS[v.arrival.status] ?? STATUS.unknown!) : null;
  const props: CoachProps = {
    sessionId: v.session.id, status: v.session.status,
    tasks: v.tasks.map((x) => ({
      id: x.id, name: x.name, minutes: x.minutes, extraMinutes: x.extraMinutes, optional: x.optional, essential: x.essential, reminder: x.reminder, status: x.status,
      skippedBy: x.skippedBy, paused: !!x.pausedAt, remainingSeconds: x.remainingSeconds, overtimeSeconds: x.overtimeSeconds, plannedStart: reg(x.plannedStart), plannedEnd: reg(x.plannedEnd),
    })),
    routineStart: reg(v.routineStart)!, leaveAt: reg(v.leaveAt)!, arriveBy: reg(v.arriveBy)!,
    percent: v.progress.percent, remainingMinutes: v.progress.remainingMinutes, overtime: v.progress.overtime,
    arrival: v.arrival && st ? { label: st.label, tone: st.tone, messages: v.arrival.messages } : null,
    recovery: v.recovery ? { plan: v.recovery.plan, behindMinutes: v.recovery.behindMinutes, messages: v.recovery.messages, missed: v.recovery.missed.map((m) => m.name),
      skippable: v.recovery.skippable.map((s) => ({ id: s.id, name: s.name, minutes: s.minutes })) } : null,
    commute: {
      messages: v.commute?.messages ?? [], notes: v.commute?.notes ?? [], lines: (v.commute?.yourLines ?? []).map((l) => `${l.name}: ${CATEGORY_LABEL[l.category]}`),
      attribution: v.commute?.attribution ?? "", freshness: v.commute?.freshness ?? "unavailable", plannerNote: v.commute?.plannerNote ?? null,
      updated: v.commute?.lastSuccessAt ? `${Math.max(Math.round((now.getTime() - v.commute.lastSuccessAt.getTime()) / 60_000), 0)} min ago` : null,
    },
    done: v.session.status === "completed" ? { leftAt: reg(v.session.leftAt), leftOnTime: v.session.leftOnTime, estimatedArrival: reg(v.session.estimatedArrivalAt), reportedOnTime: v.session.reportedOnTime } : null,
    times,
  };

  return (
    <EmployeeShell user={user}>
      <h1>Morning coach</h1>
      <Flash path="/app/routine/go" />
      <CoachPanel {...props} />
    </EmployeeShell>
  );
}
