"use server";
// Company-admin server actions. Each one re-verifies the caller (verified membership -> tenant context -> RBAC)
// and never trusts an organisation id from the form.
import type { FormState } from "@/components/Form";
import { nums, runAndRedirect, str, strOrUndef, toState } from "@/lib/actionHelpers";
import { appUrl, sendEmail } from "@/lib/mailer";
import { limitByKey } from "@/lib/rateLimit";
import { requireCompanyAdmin } from "@/lib/session";
import { previewImport, runImport, type ImportOutcome, type ImportPreview } from "@/modules/employees/bulkInvites";
import { recordSendResult, resendInvitation, revokeInvitation, createInvitation } from "@/modules/employees/invitations";
import { reactivateMember, removeMember, setMemberDepartment, setMemberRole, suspendMember } from "@/modules/employees/members";
import { createDepartment, deleteDepartment, renameDepartment } from "@/modules/organisations/departments";
import { createOffice, deleteOffice, updateOffice } from "@/modules/organisations/offices";

const inviteEmail = (org: string, token: string) => ({
  subject: `You have been invited to join ${org} on LeaveBy`,
  text: `Accept your invitation (valid 7 days): ${appUrl()}/invite/${token}\n\nYour organisation will only see that you are a member and your licence status.`,
});

// ---------- members ----------
export async function memberAction(fd: FormData): Promise<void> {
  await runAndRedirect("/company/employees", async () => {
    const { ctx, role } = await requireCompanyAdmin("org:employees.manage");
    const id = str(fd, "membershipId");
    switch (str(fd, "intent")) {
      case "suspend": await suspendMember(ctx, role, id); return "Member suspended. Their licence is free.";
      case "reactivate": await reactivateMember(ctx, role, id); return "Member reactivated.";
      case "remove": await removeMember(ctx, role, id); return "Member removed.";
      case "promote": await setMemberRole(ctx, role, id, "company_admin"); return "Member is now an administrator.";
      case "demote": await setMemberRole(ctx, role, id, "employee"); return "Administrator changed to employee.";
      case "department": await setMemberDepartment(ctx, role, id, strOrUndef(fd, "departmentId") ?? null); return "Department updated.";
      default: throw new Error("Unknown action");
    }
  });
}

// ---------- invitations ----------
export async function inviteAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const { ctx, role, organisationName } = await requireCompanyAdmin("org:invitations.send");
    await limitByKey("invite", ctx.organisationId, 100, 60 * 60_000);
    const email = str(fd, "email");
    const inv = await createInvitation(ctx, role, { email, role: "employee", departmentId: strOrUndef(fd, "departmentId") });
    try {
      await sendEmail({ to: email.trim().toLowerCase(), ...inviteEmail(organisationName, inv.token) });
      await recordSendResult(ctx, inv.invitationId, true);
    } catch (mailErr) {
      await recordSendResult(ctx, inv.invitationId, false, (mailErr as Error).message);
      return { error: "The invitation was created but the email could not be sent. Use Resend on the invitation list.", values: { email } };
    }
    return { message: `Invitation sent to ${email.trim().toLowerCase()}.` };
  } catch (e) {
    return toState(e, { email: str(fd, "email") });
  }
}

export async function invitationAction(fd: FormData): Promise<void> {
  await runAndRedirect("/company/employees", async () => {
    const { ctx, role, organisationName } = await requireCompanyAdmin("org:invitations.send");
    const id = str(fd, "invitationId");
    if (str(fd, "intent") === "revoke") {
      await revokeInvitation(ctx, role, id);
      return "Invitation revoked.";
    }
    await limitByKey("invite", ctx.organisationId, 100, 60 * 60_000);
    const r = await resendInvitation(ctx, role, id);
    try {
      await sendEmail({ to: r.email, ...inviteEmail(organisationName, r.token) });
      await recordSendResult(ctx, id, true);
    } catch (e) {
      await recordSendResult(ctx, id, false, (e as Error).message);
      throw new Error("The email could not be sent. Please try again later.");
    }
    return `Invitation resent to ${r.email}.`;
  });
}

// ---------- bulk import ----------
export interface ImportState {
  error?: string;
  csv?: string;
  preview?: ImportPreview;
  outcomes?: ImportOutcome[];
}

export async function importPreviewAction(_: ImportState, fd: FormData): Promise<ImportState> {
  const csv = str(fd, "csv");
  try {
    const { ctx, role } = await requireCompanyAdmin("org:invitations.bulk");
    return { csv, preview: await previewImport(ctx, role, csv) };
  } catch (e) {
    return { csv, error: toState(e).error };
  }
}

export async function importConfirmAction(_: ImportState, fd: FormData): Promise<ImportState> {
  const csv = str(fd, "csv"); // re-validated in full on the server; the previewed rows are never trusted
  try {
    const { ctx, role, organisationName } = await requireCompanyAdmin("org:invitations.bulk");
    await limitByKey("bulk-import", ctx.organisationId, 5, 60 * 60_000);
    const { outcomes, preview } = await runImport(ctx, role, csv, ({ email, token }) =>
      sendEmail({ to: email, ...inviteEmail(organisationName, token) }),
    );
    return { csv, preview, outcomes };
  } catch (e) {
    return { csv, error: toState(e).error };
  }
}

// ---------- offices ----------
function officeInput(fd: FormData) {
  return {
    name: str(fd, "name"), address: str(fd, "address"),
    defaultArrivalTime: str(fd, "defaultArrivalTime"), workingDays: nums(fd, "workingDays"),
  };
}
export async function officeAction(fd: FormData): Promise<void> {
  await runAndRedirect("/company/offices", async () => {
    const { ctx, role } = await requireCompanyAdmin("org:offices.manage");
    switch (str(fd, "intent")) {
      case "create": await createOffice(ctx, role, officeInput(fd)); return "Office added.";
      case "update": await updateOffice(ctx, role, str(fd, "id"), officeInput(fd)); return "Office updated.";
      case "delete": await deleteOffice(ctx, role, str(fd, "id")); return "Office deleted.";
      default: throw new Error("Unknown action");
    }
  });
}

// ---------- departments ----------
export async function departmentAction(fd: FormData): Promise<void> {
  await runAndRedirect("/company/departments", async () => {
    const { ctx, role } = await requireCompanyAdmin("org:departments.manage");
    switch (str(fd, "intent")) {
      case "create": await createDepartment(ctx, role, str(fd, "name")); return "Department added.";
      case "rename": await renameDepartment(ctx, role, str(fd, "id"), str(fd, "name")); return "Department renamed.";
      case "delete": await deleteDepartment(ctx, role, str(fd, "id")); return "Department deleted. Its members were kept.";
      default: throw new Error("Unknown action");
    }
  });
}
