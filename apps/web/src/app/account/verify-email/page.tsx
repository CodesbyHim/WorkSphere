import type { Metadata } from "next";
import { EmailVerification } from "./email-verification";

export const metadata: Metadata = { title: "Verify your email | WorkSphere", referrer: "no-referrer" };
export const dynamic = "force-dynamic";

export default function VerifyEmailPage() {
  return <EmailVerification />;
}
