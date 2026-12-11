import type { Metadata } from "next";
import Link from "next/link";
import { Field, Form } from "@/components/Form";
import { registerAction } from "../actions";
import { safeNext } from "@/lib/session";

export const metadata: Metadata = { title: "Create account" };

export default async function RegisterPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const next = safeNext((await searchParams).next) ?? "";
  return (
    <main className="center-page">
      <div className="card narrow stack">
        <div className="brand">LEAVEBY</div>
        <h1>Create your account</h1>
        <Form action={registerAction} submit="Create account">
          <input type="hidden" name="next" value={next} />
          <Field label="Full name" name="fullName" autoComplete="name" required />
          <Field label="Email" name="email" type="email" autoComplete="email" required />
          <Field label="Password" name="password" type="password" autoComplete="new-password" minLength={12} required hint="At least 12 characters." />
        </Form>
        <p className="muted">
          Already have an account? <Link href={`/login${next ? `?next=${encodeURIComponent(next)}` : ""}`}>Sign in</Link>
        </p>
        <p className="muted">Setting up LeaveBy for your company? Create an account first, then register your company.</p>
      </div>
    </main>
  );
}
