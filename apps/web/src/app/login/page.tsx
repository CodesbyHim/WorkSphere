import { Suspense } from "react";
import { LoginForm } from "./login-form";

export const dynamic = "force-dynamic";

export default function LoginPage() {
  return <Suspense fallback={<main className="grid min-h-dvh place-items-center">Loading sign in…</main>}>
    <LoginForm registrationEnabled={process.env.REGISTRATION_ENABLED === "true"}
      recoveryEnabled={process.env.PASSWORD_RECOVERY_ENABLED === "true"} />
  </Suspense>;
}
