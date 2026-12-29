"use client";

import Link from "next/link";
import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, apiRequest, auth } from "@/lib/auth-client";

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

  const button = "rounded-lg bg-teal-800 px-4 py-2 font-semibold text-white disabled:opacity-60";
  return <main className="mx-auto max-w-md space-y-4 p-6">
    <h1 className="text-2xl font-semibold">Verify your email</h1>
    {state === "ready" && <button className={button} disabled={busy} onClick={() => void submit()}>Verify email</button>}
    {state === "signin" && <form method="post" className="space-y-3" onSubmit={submit}>
      <p>Sign in to the account that requested this link.</p>
      <label className="block">Email <input className="block w-full rounded border p-2" name="email" type="email" autoComplete="username" required /></label>
      <label className="block">Password <input className="block w-full rounded border p-2" name="password" type="password" autoComplete="current-password" required /></label>
      <button className={button} disabled={busy}>Sign in</button>
    </form>}
    {state === "done" && <p role="status">Your email is verified. <Link href="/api/workspace/account" className="underline">Return to account settings</Link></p>}
    {state === "invalid" && <p role="status">This verification link is unavailable. Open a current link from your email.</p>}
    {error && <p role="alert">{error}</p>}
  </main>;
}
