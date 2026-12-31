import { Suspense } from "react";
import { AuthFrame } from "../auth-frame";
import { demoAccess } from "../public/demo-access";
import { LoginForm } from "./login-form";

export const dynamic = "force-dynamic";

export default function LoginPage() {
  return <Suspense fallback={<AuthFrame title="Sign in"><p role="status">Loading sign in…</p></AuthFrame>}>
    <LoginForm registrationEnabled={process.env.REGISTRATION_ENABLED === "true"}
      registrationRestricted={demoAccess().registrationRestricted}
      recoveryEnabled={process.env.PASSWORD_RECOVERY_ENABLED === "true"} />
  </Suspense>;
}
