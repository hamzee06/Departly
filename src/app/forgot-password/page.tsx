import type { Metadata } from "next";
import Link from "next/link";
import { Field, Form } from "@/components/Form";
import { forgotAction } from "../actions";

export const metadata: Metadata = { title: "Reset password" };

export default function ForgotPage() {
  return (
    <main className="center-page">
      <div className="card narrow stack">
        <div className="brand">LEAVEBY</div>
        <h1>Reset your password</h1>
        <Form action={forgotAction} submit="Send reset link">
          <Field label="Email" name="email" type="email" autoComplete="email" required />
        </Form>
        <Link href="/login">Back to sign in</Link>
      </div>
    </main>
  );
}
