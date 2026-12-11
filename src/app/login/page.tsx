import type { Metadata } from "next";
import Link from "next/link";
import { Field, Form } from "@/components/Form";
import { loginAction } from "../actions";
import { safeNext } from "@/lib/session";

export const metadata: Metadata = { title: "Sign in" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string; reset?: string; deleted?: string }> }) {
  const sp = await searchParams;
  const next = safeNext(sp.next) ?? "";
  return (
    <main className="center-page">
      <div className="card narrow stack">
        <div className="brand">LEAVEBY</div>
        <h1>Sign in</h1>
        {sp.reset && <p className="alert alert-ok">Password updated. Please sign in.</p>}
        {sp.deleted === "1" && <p role="status" className="alert alert-ok">Your account and personal data have been deleted.</p>}
        <Form action={loginAction} submit="Sign in">
          <input type="hidden" name="next" value={next} />
          <Field label="Email" name="email" type="email" autoComplete="email" required />
          <Field label="Password" name="password" type="password" autoComplete="current-password" required />
        </Form>
        <div className="row">
          <Link href="/forgot-password">Forgot password?</Link>
          <Link href={`/register${next ? `?next=${encodeURIComponent(next)}` : ""}`}>Create account</Link>
        </div>
      </div>
    </main>
  );
}
