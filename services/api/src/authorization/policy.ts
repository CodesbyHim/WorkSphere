export const roles = ["owner", "manager", "member", "auditor"] as const;
export type OrganizationRole = typeof roles[number];

// Capabilities are limited to the approved organization role matrix. Project
// capabilities need persisted project grants and are deliberately absent here.
export const organizationPermissions = [
  "membership.read.self", "organization.manage", "invitations.manage",
  "roles.manage", "teams.manage", "projects.create", "projects.archive",
  "project_grants.manage", "audit.read.organization",
] as const;
export type OrganizationPermission = typeof organizationPermissions[number];

const ownerPermissions: readonly OrganizationPermission[] = organizationPermissions;
const ownMembership: readonly OrganizationPermission[] = ["membership.read.self"];
export const rolePermissions: Readonly<Record<OrganizationRole, readonly OrganizationPermission[]>> = {
  owner: ownerPermissions,
  manager: ownMembership,
  member: ownMembership,
  auditor: ownMembership,
};

export function isOrganizationRole(value: string): value is OrganizationRole {
  return roles.some((role) => role === value);
}

export function hasOrganizationPermission(role: string, permission: OrganizationPermission): boolean {
  return isOrganizationRole(role) && rolePermissions[role].includes(permission);
}
