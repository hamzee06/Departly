import { Shell } from "@/components/Shell";
import { unreadCount } from "@/modules/notifications/queue";

export async function EmployeeShell({ user, children }: { user: { userId: string; fullName: string; email: string }; children: React.ReactNode }) {
  const unread = await unreadCount(user.userId);
  const nav = [
    { href: "/app", label: "Today" },
    { href: "/app/routine", label: "Morning routine" },
    { href: "/app/commute", label: "My commute" },
    { href: "/app/notifications", label: unread > 0 ? `Notifications (${unread} new)` : "Notifications" },
    { href: "/app/onboarding", label: "Setup" },
  ];
  return (
    <Shell area="Employee" title="My LeaveBy" nav={nav} user={user}>
      {children}
    </Shell>
  );
}
