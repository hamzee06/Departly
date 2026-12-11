import { Shell } from "@/components/Shell";

export const ADMIN_NAV = [
  { href: "/admin", label: "Overview" },
  { href: "/admin/companies", label: "Companies" },
  { href: "/admin/plans", label: "Plans & pricing" },
  { href: "/admin/invoices", label: "Invoices" },
  { href: "/admin/analytics", label: "Analytics" },
  { href: "/admin/system", label: "System health" },
  { href: "/admin/audit", label: "Audit log" },
];

export function AdminShell({ title, user, children }: { title: string; user: { fullName: string; email: string }; children: React.ReactNode }) {
  return (
    <Shell area="Platform admin" title={title} nav={ADMIN_NAV} user={user}>
      {children}
    </Shell>
  );
}
