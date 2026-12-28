"use client";

import Link from "next/link";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ApiError, auth } from "@/lib/auth-client";

const input = "mt-1 block w-full rounded-lg border border-stone-400 px-3 py-2 focus-visible:outline-2 focus-visible:outline-teal-700";
const button = "rounded-lg bg-teal-800 px-4 py-3 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 disabled:opacity-60";
const link = "font-medium text-teal-800 underline underline-offset-2";
const genericError = "Registration is temporarily unavailable. Try again shortly.";

function Frame({ title, children }: { title: string; children: ReactNode }) {
  return <main className="grid min-h-dvh place-items-center px-5 py-10">
    <section className="w-full max-w-md space-y-5 rounded-2xl border border-stone-200 bg-white p-7 shadow-sm sm:p-10">
      <p className="text-2xl font-bold text-teal-800">WorkSphere</p>
      <h1 className="text-3xl font-semibold">{title}</h1>
      {children}
    </section>
  </main>;
}

export function RegistrationRequest() {
  const [ready, setReady] = useState(false);
  const [email, setEmail] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [cooldown, setCooldown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    setReady(true);
    return () => { pending.current?.abort(); clearTimeout(timer.current); };
  }, []);

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (pending.current || cooldown) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError("");
    try {
      await auth.requestRegistration(email.trim(), controller.signal);
      setAccepted(true);
      setCooldown(true);
      timer.current = setTimeout(() => setCooldown(false), 90_000);
    } catch (cause) {
      if (!controller.signal.aborted) {
        const status = cause instanceof ApiError ? cause.status : undefined;
        setError(status === 400 ? "Enter a valid email address."
          : status === 429 ? "Too many requests. Wait a minute before trying again." : genericError);
      }
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  function edit() {
    clearTimeout(timer.current);
    setAccepted(false);
    setCooldown(false);
    setError("");
  }
  return <Frame title={accepted ? "Check your email" : "Create an account"}>
    {accepted ? <>
      <p role="status">If this address can be used to register, you’ll receive a link to continue.</p>
      <p className="break-all">{email.trim()}</p>
      <div className="flex flex-wrap gap-3">
        <button className={button} disabled={busy || cooldown} onClick={() => void submit()}>{busy ? "Sending…" : "Resend email"}</button>
        <button type="button" className={link} disabled={busy} onClick={edit}>Change email address</button>
      </div>
      {cooldown && <p className="text-sm text-stone-600">You can resend after 90 seconds.</p>}
    </> : <form method="post" onSubmit={submit} className="space-y-4">
      <label className="block">Email <input className={input} disabled={!ready || busy} required type="email" autoComplete="email" maxLength={320}
        value={email} onChange={event => setEmail(event.target.value)} /></label>
      <button disabled={!ready || busy} className={button}>{busy ? "Sending…" : "Send verification email"}</button>
    </form>}
    {error && <p role="alert">{error}</p>}
    <Link href="/login" className={link}>Sign in</Link>
  </Frame>;
}

export function RegistrationProof() {
  const token = useRef("");
  const pending = useRef<AbortController | null>(null);
  const [stage, setStage] = useState<"loading" | "check" | "form" | "invalid" | "done">("loading");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useLayoutEffect(() => {
    const fragment = window.location.hash.slice(1);
    if (fragment) window.history.replaceState(window.history.state, "", window.location.pathname);
    if (/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(fragment)) token.current = fragment;
    setStage(token.current ? "check" : "invalid");
    const clear = () => {
      token.current = "";
      pending.current?.abort();
      setStage("invalid");
    };
    window.addEventListener("pagehide", clear);
    return () => { pending.current?.abort(); window.removeEventListener("pagehide", clear); };
  }, []);

  async function proceed(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (!token.current || pending.current) return;
    const form = event?.currentTarget;
    const fields = form && new FormData(form);
    const name = String(fields?.get("name") ?? "").trim();
    const password = String(fields?.get("password") ?? "");
    setError("");
    if (fields && (password !== fields.get("confirmation") || !name || /[\p{Cc}\p{Cf}]/u.test(name) ||
      Array.from(password).length < 15 || Array.from(password).length > 128)) {
      setError("Enter a display name and matching passwords of 15 to 128 characters.");
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      if (fields) {
        form?.reset();
        await auth.completeRegistration(token.current, name, password, controller.signal);
        token.current = "";
        setStage("done");
      } else {
        await auth.checkRegistration(token.current, controller.signal);
        setStage("form");
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && (cause.code === "INVALID_OR_EXPIRED_LINK" || cause.status === 404)) {
        token.current = "";
        setStage("invalid");
      } else if (cause instanceof ApiError && cause.code === "SESSION_ACTIVE") {
        setError("Sign out of your current WorkSphere session before creating another account.");
      } else {
        setError(cause instanceof ApiError && cause.status === 429 ? "Too many attempts. Wait a minute before trying again." : genericError);
      }
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return <Frame title={stage === "done" ? "Account created" : "Finish creating your account"}>
    {stage === "loading" && <p role="status">Opening verification link…</p>}
    {stage === "check" && <button className={button} disabled={busy} onClick={() => void proceed()}>{busy ? "Checking link…" : "Continue"}</button>}
    {stage === "form" && <form method="post" className="space-y-4" onSubmit={proceed}>
      <label className="block">Display name <input className={input} name="name" autoComplete="name" maxLength={120} required /></label>
      <label className="block">Password <input className={input} name="password" type="password" autoComplete="new-password" required /></label>
      <p className="text-sm text-stone-600">Use 15 to 128 characters.</p>
      <label className="block">Confirm password <input className={input} name="confirmation" type="password" autoComplete="new-password" required /></label>
      <button className={button} disabled={busy}>{busy ? "Creating account…" : "Create account"}</button>
    </form>}
    {stage === "invalid" && <div className="space-y-2">
      <p role="status">This verification link is invalid or expired.</p>
      <p><Link href="/register" className={link}>Request a new link</Link> or <Link href="/login" className={link}>sign in</Link>.</p>
    </div>}
    {stage === "done" && <p role="status">Your account is ready. <Link href="/login" className={link}>Sign in</Link></p>}
    {error && <p role="alert">{error}</p>}
  </Frame>;
}
