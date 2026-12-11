"use client";

/** Submit button that asks for confirmation first (for remove / revoke / delete). */
export function ConfirmButton({ label, message, className = "btn" }: { label: string; message: string; className?: string }) {
  return (
    <button
      className={className}
      onClick={(e) => {
        if (!window.confirm(message)) e.preventDefault();
      }}
    >
      {label}
    </button>
  );
}
