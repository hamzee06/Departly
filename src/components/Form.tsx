"use client";
import { createContext, useActionState, useContext, type ReactNode } from "react";

export interface FormState {
  error?: string;
  message?: string;
  /** Non-secret field values to re-show after a failed submit (React 19 clears uncontrolled fields after an action). */
  values?: Record<string, string>;
}
type Action = (prev: FormState, formData: FormData) => Promise<FormState>;

const ValuesContext = createContext<Record<string, string>>({});

/** Thin wrapper over a Server Action: shows errors/success, disables the button while pending. */
export function Form({ action, children, submit, className }: { action: Action; children: ReactNode; submit: string; className?: string }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <ValuesContext.Provider value={state.values ?? {}}>
      <form action={formAction} className={className ?? "stack"}>
        {children}
        {state.error && <p role="alert" className="alert alert-error">{state.error}</p>}
        {state.message && <p role="status" className="alert alert-ok">{state.message}</p>}
        <button className="btn btn-primary" disabled={pending}>{pending ? "Please wait…" : submit}</button>
      </form>
    </ValuesContext.Provider>
  );
}

export function Field({ label, name, type = "text", hint, ...rest }: { label: string; name: string; type?: string; hint?: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  const kept = useContext(ValuesContext)[name];
  // Passwords are never echoed back.
  const restored = type === "password" ? undefined : kept;
  return (
    <label className="field">
      <span>{label}</span>
      <input name={name} type={type} {...rest} {...(restored !== undefined ? { defaultValue: restored, key: restored } : {})} />
      {hint && <small>{hint}</small>}
    </label>
  );
}
