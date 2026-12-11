import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUser, homeFor } from "@/lib/session";

export default async function Home() {
  const u = await getCurrentUser();
  if (u) redirect(homeFor(u));
  return (
    <main className="center-page">
      <div className="card narrow stack">
        <div className="brand">LEAVEBY</div>
        <h1>Get ready, leave on time, arrive with confidence.</h1>
        <p className="muted">Commute intelligence for teams, and a morning routine coach for everyone.</p>
        <div className="row">
          <Link className="btn btn-primary" href="/register">Create account</Link>
          <Link className="btn" href="/login">Sign in</Link>
        </div>
      </div>
    </main>
  );
}
