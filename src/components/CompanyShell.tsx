import { BillingBanner } from "@/components/BillingBanner";
import { Shell } from "@/components/Shell";

export const COMPANY_NAV = [
  { href: "/company", label: "Overview" },
  { href: "/company/employees", label: "Employees" },
  { href: "/company/employees/import", label: "Bulk import" },
  { href: "/company/offices", label: "Offices" },
  { href: "/company/departments", label: "Departments" },
  { href: "/company/alerts", label: "Alerts" },
  { href: "/company/reports", label: "Reports" },
  { href: "/company/integrations", label: "Integrations" },
  { href: "/company/billing", label: "Billing" },
];

export function CompanyShell({
  organisationName, user, children,
}: {
  organisationName: string;
  user: { fullName: string; email: string };
  children: React.ReactNode;
}) {
  return (
    <Shell area="Company admin" title={organisationName} nav={COMPANY_NAV} user={user}>
      <BillingBanner />
      {children}
    </Shell>
  );
}
