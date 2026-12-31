"use client";

import Link from "next/link";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, auth } from "@/lib/auth-client";
import { AuthFrame, authButton as button, authInput as input, authLink as link } from "./auth-frame";
const flows = {
  registration: {
    request: auth.requestRegistration, check: auth.checkRegistration,
    title: "Create an account", confirmation: "If this address can be used to register, you’ll receive a link to continue.",
    description: "Start with your email address. We’ll send a verification link to finish setting up your account.",
    send: "Send verification email", formTitle: "Finish creating your account", doneTitle: "Account created",
    success: "Your account is ready.", action: "Create account", pending: "Creating account…",
    unavailable: "Registration is temporarily unavailable. Try again shortly.",
    sessionActive: "Sign out of your current WorkSphere session before creating another account.",
    start: "/register",
  },
  recovery: {
    request: auth.requestPasswordReset, check: auth.checkPasswordReset,
    title: "Forgot your password?", confirmation: "If this address can be used for password recovery, you’ll receive a link to continue.",
    description: "Enter the email address you use to sign in to WorkSphere.",
    send: "Send reset email", formTitle: "Reset your password", doneTitle: "Password updated",
    success: "You can now sign in with your new password.", action: "Reset password", pending: "Updating password…",
    unavailable: "Password recovery is temporarily unavailable. Try again shortly.",
    sessionActive: "Sign out or open the original email link in a private window to reset your password.",
    start: "/forgot-password",
  },
} as const;
type Flow = keyof typeof flows;

export function IdentityEmailRequest({ flow, restricted = false }: { flow: Flow; restricted?: boolean }) {
  const copy = flows[flow];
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
      await copy.request(email.trim(), controller.signal);
      setAccepted(true);
      setCooldown(true);
      timer.current = setTimeout(() => setCooldown(false), 90_000);
    } catch (cause) {
      if (!controller.signal.aborted) {
        const status = cause instanceof ApiError ? cause.status : undefined;
        setError(status === 400 ? "Enter a valid email address."
          : status === 429 ? "Too many requests. Wait a minute before trying again." : copy.unavailable);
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
  const restrictedDescription = flow === "registration"
    ? "Demo registration is limited to approved email addresses. If you have a demo account, sign in."
    : "Reset emails are limited to eligible demo accounts with approved email addresses. Contact the operator for help with other demo accounts.";
  const title = flow === "registration" && restricted ? "Demo registration" : copy.title;
  const requested = restricted ? "Request received" : "Check your email";
  const requesting = restricted ? "Requesting…" : "Sending…";
  return <AuthFrame title={accepted ? requested : title}
    description={restricted ? restrictedDescription : accepted ? undefined : copy.description}>
    {accepted ? <>
      <p role="status">{copy.confirmation}</p>
      <p className="break-all">{email.trim()}</p>
      <div className="flex flex-wrap gap-3">
        <button type="button" className={button} disabled={busy || cooldown} onClick={() => void submit()}>{busy ? requesting : restricted ? "Request another link" : "Resend email"}</button>
        <button type="button" className={link} disabled={busy} onClick={edit}>Change email address</button>
      </div>
      {cooldown && <p className="text-sm text-stone-600">You can resend after 90 seconds.</p>}
    </> : <form method="post" onSubmit={submit} className="space-y-4">
      <label className="block">Email <input name="email" className={input} disabled={!ready || busy} required type="email" autoComplete="email" maxLength={320} spellCheck={false}
        value={email} onChange={event => setEmail(event.target.value)} /></label>
      <button disabled={!ready || busy} className={button}>{busy ? requesting : restricted ? "Request a link" : copy.send}</button>
    </form>}
    {error && <p role="alert">{error}</p>}
    <Link href="/login" className={link}>Sign in</Link>
  </AuthFrame>;
}

export function IdentityEmailProof({ flow, restricted = false }: { flow: Flow; restricted?: boolean }) {
  const copy = flows[flow];
  const registration = flow === "registration";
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
    if (fields && (password !== fields.get("confirmation") || (registration && (!name || /[\p{Cc}\p{Cf}]/u.test(name))) ||
      Array.from(password).length < 15 || Array.from(password).length > 128)) {
      setError(registration ? "Enter a display name and matching passwords of 15 to 128 characters."
        : "Enter matching passwords of 15 to 128 characters.");
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      if (fields) {
        form?.reset();
        if (registration) await auth.completeRegistration(token.current, name, password, controller.signal);
        else await auth.completePasswordReset(token.current, password, controller.signal);
        token.current = "";
        setStage("done");
      } else {
        await copy.check(token.current, controller.signal);
        setStage("form");
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && (cause.code === "INVALID_OR_EXPIRED_LINK" || cause.status === 404)) {
        token.current = "";
        setStage("invalid");
      } else if (cause instanceof ApiError && cause.code === "SESSION_ACTIVE") {
        setError(copy.sessionActive);
      } else {
        setError(cause instanceof ApiError && cause.status === 429 ? "Too many attempts. Wait a minute before trying again." : copy.unavailable);
      }
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  const restrictedDescription = registration ? "Use the verification link for your approved demo registration."
    : "Use the reset link requested for your eligible demo account.";
  return <AuthFrame title={stage === "done" ? copy.doneTitle : copy.formTitle}
    description={restricted && stage !== "done" ? restrictedDescription : undefined}>
    {stage === "loading" && <p role="status">Opening verification link…</p>}
    {stage === "check" && <><p>Continue to check this link and open the form.</p><button type="button" className={button} disabled={busy} onClick={() => void proceed()}>{busy ? "Checking link…" : "Continue"}</button></>}
    {stage === "form" && <form method="post" className="space-y-4" onSubmit={proceed}>
      {registration && <label className="block">Display name <input className={input} name="name" autoComplete="name" maxLength={120} required /></label>}
      <div><label className="block">{registration ? "Password" : "New password"} <input className={input} name="password" type="password" autoComplete="new-password" aria-describedby="identity-password-help" required /></label>
        <p id="identity-password-help" className="mt-1.5 text-sm text-stone-600">Use 15 to 128 characters.</p></div>
      <label className="block">Confirm password <input className={input} name="confirmation" type="password" autoComplete="new-password" required /></label>
      <button className={button} disabled={busy}>{busy ? copy.pending : copy.action}</button>
    </form>}
    {stage === "invalid" && <div className="space-y-2">
      <p role="status">This verification link is invalid or expired.</p>
      <p><Link href={copy.start} className={link}>Request a new link</Link> or <Link href="/login" className={link}>sign in</Link>.</p>
    </div>}
    {stage === "done" && <p role="status">{copy.success} <Link href="/login" className={link}>Sign in</Link></p>}
    {error && <p role="alert">{error}</p>}
  </AuthFrame>;
}
