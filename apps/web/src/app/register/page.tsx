import { demoAccess } from "../public/demo-access";
import { notFound } from "next/navigation";
import { RegistrationRequest } from "./registration-forms";

export const dynamic = "force-dynamic";

export default function RegisterPage() {
  if (process.env.REGISTRATION_ENABLED !== "true") notFound();
  return <RegistrationRequest restricted={demoAccess().registrationRestricted} />;
}
