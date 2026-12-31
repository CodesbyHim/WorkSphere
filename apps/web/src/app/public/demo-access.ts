export function demoAccess() {
  const emailRestricted = process.env.DEMO_EMAIL_RESTRICTED === "true";
  const registrationRestricted = emailRestricted || process.env.REGISTRATION_RESTRICTED === "true";
  return { registrationRestricted, emailRestricted };
}
