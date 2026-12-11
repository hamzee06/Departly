import Link from "next/link";
import { logoutAction } from "@/app/actions";

export function Shell({
  area, title, nav, user, children,
}: {
  area: string;
  title: string;
  nav: { href: string; label: string }[];
  user: { fullName: string; email: string };
  children: React.ReactNode;
}) {
  return (
    <div className="shell">
      <aside className="sidebar" aria-label={`${area} navigation`}>
        <div className="brand" style={{ padding: "4px 12px 12px" }}>LEAVEBY</div>
        <span className="badge" style={{ margin: "0 12px 8px", width: "fit-content" }}>{area}</span>
        {nav.map((n) => (
          <Link key={n.href} href={n.href}>{n.label}</Link>
        ))}
        <div className="grow" />
      </aside>
      <div>
        <header className="topbar">
          <strong>{title}</strong>
          <div className="row">
            <Link href="/app/account">Account</Link>
            <span className="muted">{user.fullName}</span>
            <form action={logoutAction}><button className="btn">Sign out</button></form>
          </div>
        </header>
        <main className="content">{children}</main>
      </div>
    </div>
  );
}

export function Stat({ label, value, sub }: { label: string; value: React.ReactNode; sub?: string }) {
  return (
    <div className="card stat">
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {sub && <div className="muted">{sub}</div>}
    </div>
  );
}

/** Honest placeholder: states plainly that a capability does not exist yet. */
export function NotAvailable({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="card">
      <h2>{title} <span className="badge">Not available yet</span></h2>
      <p className="muted" style={{ margin: 0 }}>{children}</p>
    </div>
  );
}
