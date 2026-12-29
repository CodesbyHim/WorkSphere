import type { IdentityPurpose } from "../identity/challenge-policy.js";
import { isCanonicalIdentityToken } from "../identity/challenge-secrets.js";

const escape = (value: string) => value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
const text = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ");

export function invitationUrl(origin: string, token: string) {
  const base = new URL(origin);
  if (base.username || base.password || base.pathname !== "/" || base.search || base.hash || !/^https?:$/.test(base.protocol) ||
      !/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw new Error("INVITATION_URL_INVALID");
  return `${base.origin}/invitations/accept#${token}`;
}

export type IdentityNotice = "password_reset_notice" | "password_change_notice";
export type IdentityEmailKind = IdentityPurpose | IdentityNotice;
const product = "WorkSphere";
const proofTemplates = {
  registration: { path: "/register/verify", action: "Verify your email", intro: `Use this link to finish creating your ${product} account.` },
  password_reset: { path: "/reset-password", action: "Reset your password", intro: `Use this link to reset your ${product} password.` },
  verify_existing_email: { path: "/account/verify-email", action: "Verify your account email", intro: `Use this link to verify the email on your ${product} account.` },
};
export function identityEmailTemplate(input: { origin: string; kind: IdentityEmailKind; version: number; token?: string }) {
  if (input.version !== 1) throw new Error("EMAIL_TEMPLATE_UNSUPPORTED");
  if (input.kind === "password_reset_notice" || input.kind === "password_change_notice") {
    if (input.token !== undefined) throw new Error("IDENTITY_EMAIL_TEMPLATE_INVALID");
    const subject = input.kind === "password_reset_notice" ? `Your ${product} password was reset` : `Your ${product} password was changed`;
    const advice = "If you did not make this change, contact support or your account administrator immediately.";
    return { subject, text: `${subject}.\n\n${advice}`, html: `<p>${escape(subject)}.</p><p>${advice}</p>` };
  }
  const base = new URL(input.origin);
  if (base.origin !== input.origin || !/^https?:$/.test(base.protocol) || !input.token || !isCanonicalIdentityToken(input.token)) {
    throw new Error("IDENTITY_EMAIL_TEMPLATE_INVALID");
  }
  const { path, action, intro } = proofTemplates[input.kind];
  const link = `${base.origin}${path}#${input.token}`;
  const footer = "If you did not request this email, you can ignore it.";
  return { subject: `${action} on ${product}`, text: `${intro}\n\n${action}: ${link}\n\n${footer}`,
    html: `<p>${escape(intro)}</p><p><a href="${escape(link)}">${escape(action)}</a></p><p>${footer}</p>` };
}
export function invitationTemplate(input: { origin: string; token: string; organization: string; inviter: string; role: string; version: number }) {
  if (input.version !== 1) throw new Error("EMAIL_TEMPLATE_UNSUPPORTED");
  const organization = text(input.organization);
  const inviter = text(input.inviter);
  const role = text(input.role);
  const url = invitationUrl(input.origin, input.token);
  const intro = `${inviter} has invited you to join ${organization} on WorkSphere as ${role}.`;
  const footer = "This link expires in 24 hours. If you did not expect this invitation, ignore this email.";
  return {
    subject: `You’ve been invited to join ${organization} on WorkSphere`,
    text: `${intro}\n\nAccept invitation: ${url}\n\n${footer}`,
    html: `<p>${escape(intro)}</p><p><a href="${escape(url)}">Accept invitation</a></p><p>${footer}</p>`,
  };
}
