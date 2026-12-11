import type { Metadata } from "next";
import { Field, Form } from "@/components/Form";
import { registerCompanyAction } from "../actions";
import { requireUser } from "@/lib/session";

export const metadata: Metadata = { title: "Register your company" };

export default async function RegisterCompanyPage() {
  await requireUser();
  return (
    <main className="center-page">
      <div className="card narrow stack">
        <div className="brand">LEAVEBY</div>
        <h1>Register your company</h1>
        <p className="muted">You will start on a trial and become the company administrator.</p>
        <Form action={registerCompanyAction} submit="Create company">
          <Field label="Company name" name="name" required minLength={2} maxLength={120} />
          <Field label="Number of employees (licences)" name="licences" type="number" min={1} max={100000} defaultValue={10} required />
        </Form>
      </div>
    </main>
  );
}
