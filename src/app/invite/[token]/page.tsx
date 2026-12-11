import type { Metadata } from "next";
import Link from "next/link";
import { acceptInviteAction } from "../../actions";
import { Flash } from "@/components/Flash";
import { getCurrentUser } from "@/lib/session";

export const metadata: Metadata = { title: "Join your organisation", robots: { index: false } };

export default async function InvitePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const user = await getCurrentUser();
  const here = `/invite/${encodeURIComponent(token)}`;
  return (
    <main className="center-page">
      <div className="card narrow stack">
        <div className="brand">LEAVEBY</div>
        <h1>You have been invited</h1>
        <Flash path={here} />
        {user ? (
          <>
            <p>
              Signed in as <strong>{user.email}</strong>. The invitation must have been sent to this address.
            </p>
            <p className="muted">
              By joining, your organisation can see that you are a member and your licence status. It cannot see your home
              address, routes, journey history or routine.
            </p>
            <form action={acceptInviteAction.bind(null, token)}>
              <button className="btn btn-primary">Accept and join</button>
            </form>
          </>
        ) : (
          <>
            <p>Sign in with the email address that received this invitation, or create an account with it.</p>
            <div className="row">
              <Link className="btn btn-primary" href={`/login?next=${encodeURIComponent(here)}`}>Sign in</Link>
              <Link className="btn" href={`/register?next=${encodeURIComponent(here)}`}>Create account</Link>
            </div>
          </>
        )}
      </div>
    </main>
  );
}
