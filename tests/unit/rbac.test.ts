import { describe, expect, it } from "vitest";
import { assertCan, can, ForbiddenError, PERMISSIONS_FOR_TEST } from "./rbac-helpers";

describe("rbac", () => {
  it("company admin cannot use platform functions", () => {
    for (const p of PERMISSIONS_FOR_TEST.platform) expect(can("company_admin", p)).toBe(false);
  });
  it("employees and individuals cannot use org or platform functions", () => {
    for (const role of ["employee", "individual"] as const) {
      for (const p of [...PERMISSIONS_FOR_TEST.platform, ...PERMISSIONS_FOR_TEST.company]) {
        expect(can(role, p)).toBe(false);
      }
    }
  });
  it("super admin has no org-management permissions (it is platform-level)", () => {
    for (const p of PERMISSIONS_FOR_TEST.company) expect(can("super_admin", p)).toBe(false);
  });
  it("everyone can manage their own personal data", () => {
    for (const role of ["super_admin", "company_admin", "employee", "individual"] as const) {
      for (const p of PERMISSIONS_FOR_TEST.personal) expect(can(role, p)).toBe(true);
    }
  });
  it("no permission exposes another person's commute data to admins", () => {
    const all = Object.values(PERMISSIONS_FOR_TEST).flat();
    expect(all.filter((p) => /commute|routine|history|route/.test(p) && !p.startsWith("me:"))).toEqual([]);
  });
  it("assertCan throws ForbiddenError with status 403", () => {
    expect(() => assertCan("employee", "org:employees.manage")).toThrow(ForbiddenError);
    expect(() => assertCan("company_admin", "org:employees.manage")).not.toThrow();
  });
});
