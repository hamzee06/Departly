import { ROLE_PERMISSIONS, type Permission } from "../../src/modules/rbac/permissions";

export { assertCan, can, ForbiddenError } from "../../src/modules/rbac/permissions";

// Derive groups from the permission names so tests fail if a new permission is added to the wrong group.
const all = new Set<Permission>();
for (const set of Object.values(ROLE_PERMISSIONS)) for (const p of set) all.add(p);

export const PERMISSIONS_FOR_TEST = {
  platform: [...all].filter((p) => p.startsWith("platform:")),
  company: [...all].filter((p) => p.startsWith("org:")),
  personal: [...all].filter((p) => p.startsWith("me:")),
};
