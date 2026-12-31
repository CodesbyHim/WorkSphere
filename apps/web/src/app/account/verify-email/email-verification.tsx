"use client";

import Link from "next/link";
import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, apiRequest, auth } from "@/lib/auth-client";
import { AuthFrame, authButton, authInput, authLink } from "../../auth-frame";

export function EmailVerification() {
  const token = useRef("");
  const pending = useRef<AbortController | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "signin" | "done" | "invalid">("loading");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useLayoutEffect(() => {
    const fragment = window.location.hash.slice(1);
    if (fragment) window.history.replaceState(window.history.state, "", window.location.pathname);
    if (/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(fragment)) token.current = fragment;
    setState(token.current ? "ready" : "invalid");
    const clear = () => {
      token.current = "";
      pending.current?.abort();
      pending.current = null;
      setBusy(false);
      setState("invalid");
    };
    window.addEventListener("pagehide", clear);
    return () => {
      pending.current?.abort();
      window.removeEventListener("pagehide", clear);
    };
  }, []);

  async function submit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (pending.current || !token.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError("");
    try {
      if (event) {
        const form = event.currentTarget;
        const values = new FormData(form);
        form.reset();
        await auth.login(String(values.get("email") ?? ""), String(values.get("password") ?? ""));
        if (!controller.signal.aborted) setState("ready");
      } else {
        await apiRequest("auth/account/email-verification/complete", "POST", { token: token.current }, { signal: controller.signal });
        token.current = "";
        if (!controller.signal.aborted) setState("done");
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (!event && cause instanceof ApiError && cause.status === 401) setState("signin");
      else if (!event && cause instanceof ApiError && [400, 404].includes(cause.status)) {
        token.current = "";
        setState("invalid");
      } else setError(event ? "Sign-in failed. Check your credentials and try again." : "Verification is temporarily unavailable. Try again shortly.");
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(false); }
    }
  }

  return <AuthFrame title="Verify your email">
    {state === "loading" && <p role="status">Opening verification link…</p>}
    {state === "ready" && <><p>Confirm the email address associated with your account.</p>
      <button type="button" className={authButton} disabled={busy} onClick={() => void submit()}>{busy ? "Verifying…" : "Verify email"}</button></>}
    {state === "signin" && <form method="post" className="space-y-3" onSubmit={submit}>
      <p>Sign in to the account that requested this link.</p>
      <label className="block">Email <input className={authInput} name="email" type="email" autoComplete="username" spellCheck={false} required /></label>
      <label className="block">Password <input className={authInput} name="password" type="password" autoComplete="current-password" required /></label>
      <button type="submit" className={authButton} disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
    </form>}
    {state === "done" && <p role="status">Your email is verified. <Link href="/api/workspace/account" className={authLink}>Return to account settings</Link></p>}
    {state === "invalid" && <p role="status">This verification link is unavailable. Open a current link from your email.</p>}
    {error && <p role="alert">{error}</p>}
  </AuthFrame>;
}
