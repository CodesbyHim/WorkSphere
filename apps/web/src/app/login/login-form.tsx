"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { ApiError, auth, safeDestination } from "@/lib/auth-client";
import { AuthFrame, authButton, authInput, authLink } from "../auth-frame";

export function LoginForm({ registrationEnabled = false, recoveryEnabled = false, registrationRestricted = false }: {
  registrationEnabled?: boolean; recoveryEnabled?: boolean; registrationRestricted?: boolean;
}) {
  const params = useSearchParams();
  const destination = safeDestination(params.get("next"));
  const [initializing, setInitializing] = useState(true);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);

  useEffect(() => {
    let active = true;
    let finished = false;
    const timer = setTimeout(() => {
      if (!active || finished) return;
      finished = true;
      setError("Unable to check your session. You can try to sign in.");
      setInitializing(false);
    }, 10_000);
    auth.me().then(() => { if (active && !finished) window.location.replace(destination); })
      .catch((cause) => {
        if (!active || finished) return;
        setInitializing(false);
        if (!(cause instanceof ApiError && cause.status === 401)) {
          setError("Unable to check your session. You can try to sign in.");
        }
      }).finally(() => { finished = true; clearTimeout(timer); });
    return () => { active = false; clearTimeout(timer); };
  }, [destination]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await auth.login(email.trim(), password);
      window.location.replace(destination);
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 401 ? "Email or password is incorrect." :
        cause instanceof ApiError && cause.status === 429 ? "Too many attempts. Please try again later." :
        cause instanceof ApiError && cause.status === 0 ? "Unable to connect. Try again." :
        "Sign in is temporarily unavailable. Please try again.");
      setBusy(false);
      submitting.current = false;
    }
  }

  return <AuthFrame title="Sign in" description="Pick up where you left off in your workspace.">
      {initializing ? <p role="status">Checking your session…</p> :
        <form method="post" onSubmit={submit} className="space-y-4">
          <div><label htmlFor="email" className="block font-medium">Email</label>
            <input id="email" name="email" type="email" autoComplete="username" spellCheck={false} required maxLength={320} value={email} onChange={(event) => setEmail(event.target.value)} className={authInput} /></div>
          <div><label htmlFor="password" className="block font-medium">Password</label>
            <div className="auth-password">
              <input id="password" name="password" type={visible ? "text" : "password"} autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} />
              <button type="button" onClick={() => setVisible(value => !value)} aria-label={visible ? "Hide password" : "Show password"} aria-pressed={visible}>{visible ? "Hide" : "Show"}</button>
            </div></div>
          {error && <p role="alert">{error}</p>}
          <button type="submit" disabled={busy} className={`${authButton} w-full`}>{busy ? "Signing in…" : "Sign in"}</button>
          {recoveryEnabled && <Link href="/forgot-password" className={authLink}>Forgot password?</Link>}
        </form>}
      {!initializing && registrationEnabled && <Link href="/register" className={authLink}>{registrationRestricted ? "Demo registration" : "Create an account"}</Link>}
  </AuthFrame>;
}
