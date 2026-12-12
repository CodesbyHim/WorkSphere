import { z } from "zod";
import { isValidPasswordLength } from "../identity/password.js";

export const invitationRoles = ["manager", "member", "auditor"] as const;
export const isInvitableRole = (role: string): role is typeof invitationRoles[number] =>
  invitationRoles.some(allowed => allowed === role);

const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const invitationAcceptance = z.strictObject({ token });
export const invitationProvisioning = invitationAcceptance.extend({
  displayName: z.string().trim().min(1).max(120).refine(name => !/\p{Cc}/u.test(name)),
  password: z.string().max(256).refine(isValidPasswordLength),
});
export const invitationCreation = z.strictObject({
  email: z.string().max(320),
  role: z.enum(invitationRoles),
});
