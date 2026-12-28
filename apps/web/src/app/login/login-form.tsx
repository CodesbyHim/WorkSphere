"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { ApiError, auth, safeDestination } from "@/lib/auth-client";

export function LoginForm({ registrationEnabled = false, recoveryEnabled = false }: {
  registrationEnabled?: boolean; recoveryEnabled?: boolean;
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

  return <main className="grid min-h-dvh place-items-center px-5 py-10">
    <div className="w-full max-w-md rounded-2xl border border-stone-200 bg-white p-7 shadow-sm sm:p-10">
      <p className="text-2xl font-bold tracking-tight text-teal-800">WorkSphere</p>
      <h1 className="mt-8 text-3xl font-semibold">Sign in</h1>
      <p className="mt-2 text-stone-600">Access your workspace.</p>
      {initializing ? <p role="status" className="mt-8">Checking your session…</p> :
        <form onSubmit={submit} className="mt-8 space-y-5">
          <div><label htmlFor="email" className="block font-medium">Email</label>
            <input id="email" type="email" autoComplete="username" required maxLength={320} value={email} onChange={(event) => setEmail(event.target.value)} className="mt-2 w-full rounded-lg border border-stone-400 px-3 py-2 focus-visible:outline-2 focus-visible:outline-teal-700" /></div>
          <div><label htmlFor="password" className="block font-medium">Password</label>
            <div className="mt-2 flex rounded-lg border border-stone-400 focus-within:outline-2 focus-within:outline-teal-700">
              <input id="password" type={visible ? "text" : "password"} autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} className="min-w-0 flex-1 px-3 py-2 outline-none" />
              <button type="button" onClick={() => setVisible(!visible)} aria-label={visible ? "Hide password" : "Show password"} aria-pressed={visible} className="px-3 text-sm font-medium text-teal-800 focus-visible:outline-2 focus-visible:outline-teal-700">{visible ? "Hide" : "Show"}</button>
            </div></div>
          {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
          <button type="submit" disabled={busy} className="w-full rounded-lg bg-teal-800 px-4 py-3 font-semibold text-white hover:bg-teal-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 disabled:opacity-60">{busy ? "Signing in…" : "Sign in"}</button>
          {recoveryEnabled && <Link href="/forgot-password" className="inline-block font-medium text-teal-800 underline">Forgot password?</Link>}
        </form>}
      {!initializing && registrationEnabled && <Link href="/register" className="mt-5 inline-block font-medium text-teal-800 underline">Create an account</Link>}
    </div>
  </main>;
}
