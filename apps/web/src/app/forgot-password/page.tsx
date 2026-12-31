import { demoAccess } from "../public/demo-access";
import { notFound } from "next/navigation";
import { IdentityEmailRequest } from "../identity-email-forms";

export const dynamic = "force-dynamic";

export default function ForgotPasswordPage() {
  if (process.env.PASSWORD_RECOVERY_ENABLED !== "true") notFound();
  return <IdentityEmailRequest flow="recovery" restricted={demoAccess().emailRestricted} />;
}
