import type { Metadata } from "next";
import { demoAccess } from "../public/demo-access";
import { notFound } from "next/navigation";
import { IdentityEmailProof } from "../identity-email-forms";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Reset your password | WorkSphere", referrer: "no-referrer" };

export default function ResetPasswordPage() {
  if (process.env.PASSWORD_RECOVERY_ENABLED !== "true") notFound();
  return <IdentityEmailProof flow="recovery" restricted={demoAccess().emailRestricted} />;
}
