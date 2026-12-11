import type { Metadata } from "next";
import Link from "next/link";
import { EmployeeShell } from "@/components/EmployeeShell";
import { requireUser } from "@/lib/session";
import { listMyNotifications } from "@/modules/notifications/queue";
import { markAllReadAction, markOneReadAction } from "../commute/actions";

export const metadata: Metadata = { title: "Notifications" };
export const dynamic = "force-dynamic";

const KIND: Record<string, string> = { incident: "Disruption", briefing: "Briefing", departure_update: "Departure update", leave_reminder: "Reminder", announcement: "From your workplace", routine_start: "Routine", routine_update: "Routine update", night_before: "Tonight", weekly_report: "Weekly summary" };

export default async function NotificationsPage() {
  const user = await requireUser();
  const items = await listMyNotifications(user.userId, 100);
  const unread = items.filter((i) => !i.readAt).length;
  return (
    <EmployeeShell user={user}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>Notifications</h1>
        {unread > 0 && <form action={markAllReadAction}><button className="btn">Mark all as read</button></form>}
      </div>
      <p className="muted">Only you can see these. <Link href="/app/onboarding?step=5">Change how you are notified</Link>.</p>
      {items.length === 0 ? <p className="empty card">Nothing yet. You will see disruption alerts and your morning briefing here.</p> : (
        <div className="stack">
          {items.map((n) => (
            <article key={n.id} className="card" aria-label={n.title} style={n.readAt ? undefined : { borderColor: "var(--brand)" }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <span><span className="badge">{KIND[n.kind] ?? n.kind}</span> {!n.readAt && <strong>New</strong>}</span>
                <span className="muted" style={{ fontSize: ".85rem" }}>{new Date(n.createdAt).toLocaleString("en-GB", { timeZone: "Europe/London", dateStyle: "medium", timeStyle: "short" })}</span>
              </div>
              <h2 style={{ marginTop: 8 }}>{n.title}</h2>
              <p style={{ whiteSpace: "pre-line", margin: 0 }}>{n.body}</p>
              {!n.readAt && <form action={markOneReadAction} style={{ marginTop: 8 }}><input type="hidden" name="id" value={n.id} /><button className="btn">Mark as read</button></form>}
            </article>
          ))}
        </div>
      )}
    </EmployeeShell>
  );
}
