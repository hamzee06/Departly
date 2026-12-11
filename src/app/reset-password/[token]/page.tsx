import type { Metadata } from "next";
import { Field, Form } from "@/components/Form";
import { resetAction } from "../../actions";

export const metadata: Metadata = { title: "Choose a new password", robots: { index: false } };

export default async function ResetPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return (
    <main className="center-page">
      <div className="card narrow stack">
        <div className="brand">LEAVEBY</div>
        <h1>Choose a new password</h1>
        <Form action={resetAction.bind(null, token)} submit="Update password">
          <Field label="New password" name="password" type="password" autoComplete="new-password" minLength={12} required hint="At least 12 characters." />
        </Form>
      </div>
    </main>
  );
}
