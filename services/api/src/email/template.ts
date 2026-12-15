const escape = (value: string) => value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
const text = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ");

export function invitationUrl(origin: string, token: string) {
  const base = new URL(origin);
  if (base.username || base.password || base.pathname !== "/" || base.search || base.hash || !/^https?:$/.test(base.protocol) ||
      !/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw new Error("INVITATION_URL_INVALID");
  return `${base.origin}/invitations/accept#${token}`;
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
