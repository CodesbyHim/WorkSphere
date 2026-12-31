import type { Metadata } from "next";
import { demoAccess } from "../../public/demo-access";
import { notFound } from "next/navigation";
import { RegistrationProof } from "../registration-forms";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Create your account | WorkSphere", referrer: "no-referrer" };

export default function VerifyRegistrationPage() {
  if (process.env.REGISTRATION_ENABLED !== "true") notFound();
  return <RegistrationProof restricted={demoAccess().registrationRestricted} />;
}
