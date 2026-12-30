"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, auth, getSessionGeneration, type AccountProfile } from "@/lib/auth-client";
import { useWorkspaceQuerySession, workspaceKeys } from "../workspace-query";
import { WorkspaceAvatar, WorkspaceBadge, WorkspaceIcon } from "../workspace-primitives";

const panel = "workspace-surface space-y-4";
const input = "workspace-input";
const button = "workspace-primary-action disabled:opacity-60";
const secondary = "workspace-header-button disabled:opacity-60";
const passwordLengthValid = (value: string) => value.length <= 256 && Array.from(value).length >= 15 && Array.from(value).length <= 128;

function errorMessage(error: unknown, fallback: string, passwordProof = false) {
  if (error instanceof ApiError) {
    if (passwordProof && error.code === "AUTHENTICATION_FAILED") return "Could not confirm your current password. Try again.";
    if (error.code === "PASSWORD_UNCHANGED") return "Choose a password different from your current password.";
    if (error.status === 429) return "Too many attempts. Wait before trying again.";
    if (error.status === 0) return "Unable to connect. Try again.";
  }
  return fallback;
}

function ProfileForm({ account, onSave }: { account: AccountProfile; onSave: (name: string) => Promise<void> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const displayName = draft ?? account.displayName;
  const nameInput = useRef<HTMLInputElement>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const name = displayName.trim();
    setSaved(false);
    setError("");
    if (!name || name.length > 120 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(name)) {
      setError("Enter a display name of 1 to 120 characters without invisible formatting characters.");
      nameInput.current?.focus();
      return;
    }
    setBusy(true);
    try {
      await onSave(name);
      setDraft(null);
      setSaved(true);
    } catch (cause) {
      setError(errorMessage(cause, "Could not save your profile. Try again."));
    } finally { setBusy(false); }
  }

  return <section className={panel} aria-labelledby="account-profile-heading">
    <div className="workspace-account-profile">
      <WorkspaceAvatar name={account.displayName} />
      <div className="min-w-0"><h2 id="account-profile-heading" className="workspace-section-title">Profile</h2>
        <p className="font-medium [overflow-wrap:anywhere]">{account.displayName}</p>
      </div>
    </div>
    <form method="post" onSubmit={submit} className="space-y-4">
      <label className="block font-medium">Display name
        <input className={input} name="displayName" value={displayName} onChange={event => {
          setDraft(event.target.value); setSaved(false); setError("");
        }} ref={nameInput} disabled={busy} autoComplete="name" aria-invalid={Boolean(error) || undefined}
          aria-describedby={error ? "account-profile-error" : undefined} />
      </label>
      <label className="block font-medium">Primary email
        <input className={input} name="email" value={account.normalizedEmail} readOnly type="email" autoComplete="username" />
      </label>
      <div className="flex flex-wrap gap-3">
        <button className={button} disabled={busy || draft === null || displayName === account.displayName}>{busy ? "Saving…" : "Save changes"}</button>
        <button className={secondary} type="button" disabled={busy || draft === null} onClick={() => {
          setDraft(null); setError(""); setSaved(false);
        }}>Cancel</button>
      </div>
      {error && <p id="account-profile-error" role="alert" className="text-sm text-red-800">{error}</p>}
      {saved && <p role="status" className="text-sm text-teal-800">Profile saved.</p>}
    </form>
  </section>;
}

function VerificationForm({ account }: { account: AccountProfile }) {
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [cooldown, setCooldown] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!cooldown) return;
    const timer = setTimeout(() => setCooldown(false), 90_000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || cooldown) return;
    const form = event.currentTarget;
    const password = String(new FormData(form).get("current") ?? "");
    form.reset();
    setBusy(true);
    setError("");
    try {
      await auth.requestEmailVerification(password);
      setAccepted(true);
      setCooldown(true);
    } catch (cause) {
      setError(errorMessage(cause, "Could not request verification. Try again.", true));
    } finally { setBusy(false); }
  }

  return <section className={panel} aria-labelledby="account-verification-heading">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 id="account-verification-heading" className="workspace-section-title">Email verification</h2>
      <WorkspaceBadge tone={account.emailVerifiedAt ? "success" : "warning"}>{account.emailVerifiedAt ? "Verified" : "Unverified"}</WorkspaceBadge>
    </div>
    {account.emailVerifiedAt ? <p className="text-stone-700">Your primary email address has been verified.</p>
      : account.canRequestEmailVerification ? <>
        <p className="text-stone-700">Confirm your password to request a verification link for your primary email.</p>
        <form method="post" onSubmit={submit} className="space-y-4">
          <label className="block font-medium">Current password for verification
            <input className={input} name="current" type="password" autoComplete="current-password" required maxLength={256} disabled={busy || cooldown} />
          </label>
          <button className={button} disabled={busy || cooldown}>{busy ? "Sending…" : accepted ? "Resend verification email" : "Send verification email"}</button>
          {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
        </form>
        {accepted && <p role="status" className="text-sm text-teal-800">If a link can be sent, it will arrive at your primary email address.</p>}
        {cooldown && <p className="text-sm text-stone-600">You can request another email after 90 seconds.</p>}
      </> : <p className="text-stone-700">Email verification is currently unavailable for this account.</p>}
  </section>;
}

function PasswordForm() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const newInput = useRef<HTMLInputElement>(null);
  const confirmationInput = useRef<HTMLInputElement>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const current = String(values.get("current") ?? "");
    const password = String(values.get("password") ?? "");
    setError("");
    if (!passwordLengthValid(password) || password === current) {
      setError(password === current ? "Choose a password different from your current password." : "Use 15 to 128 characters for your new password.");
      newInput.current?.focus();
      return;
    }
    if (password !== values.get("confirmation")) {
      setError("The new passwords must match.");
      confirmationInput.current?.focus();
      return;
    }
    form.reset();
    setBusy(true);
    try { await auth.changePassword(current, password); }
    catch (cause) {
      setError(errorMessage(cause, "Could not confirm the password change. Try signing in or try again.", true));
      setBusy(false);
    }
  }

  return <section className={panel} aria-labelledby="account-password-heading">
    <h2 id="account-password-heading" className="workspace-section-title">Change password</h2>
    <p className="text-stone-700">Changing your password signs you out of all sessions. Sign in again with your new password.</p>
    <form method="post" onSubmit={submit} className="space-y-4">
      <label className="block font-medium">Current password
        <input className={input} type="password" name="current" autoComplete="current-password" required maxLength={256} disabled={busy} />
      </label>
      <label className="block font-medium">New password
        <input className={input} type="password" name="password" autoComplete="new-password" required maxLength={256}
          disabled={busy} aria-describedby="account-password-policy" ref={newInput} />
      </label>
      <p id="account-password-policy" className="text-sm text-stone-600">Use 15 to 128 characters.</p>
      <label className="block font-medium">Confirm new password
        <input className={input} type="password" name="confirmation" autoComplete="new-password" required maxLength={256}
          disabled={busy} ref={confirmationInput} />
      </label>
      <button className={button} disabled={busy}>{busy ? "Changing password…" : "Change password"}</button>
      {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
    </form>
  </section>;
}

export function AccountSettings() {
  const client = useQueryClient();
  const router = useRouter();
  const session = useWorkspaceQuerySession();
  const queryKey = [...workspaceKeys.session(session), "account"];
  const { data: account, isPending, refetch } = useQuery({ queryKey, queryFn: ({ signal }) => auth.account(signal), staleTime: 0 });

  return <div className="workspace-page-stack">
    <header className="workspace-page-header"><div><h1>Account settings</h1><p>Manage your profile, sign-in details, and recovery options.</p></div></header>
    {account ? <div className="workspace-account-grid">
      <div className="workspace-page-stack">
      <ProfileForm account={account} onSave={async displayName => {
        const updated = await auth.updateAccount(displayName);
        await client.cancelQueries({ queryKey, exact: true });
        if (session.generation !== getSessionGeneration()) throw new ApiError(401, "SESSION_ENDED");
        client.setQueryData(queryKey, updated);
        router.refresh();
      }} />
      <VerificationForm account={account} />
      <section className={panel} aria-labelledby="account-recovery-heading">
        <h2 id="account-recovery-heading" className="workspace-section-title flex items-center gap-2"><WorkspaceIcon name="shield" />Account recovery</h2>
        {account.selfServiceRecoveryAvailable ? <p className="text-stone-700">You can reset a forgotten password using your verified email. <Link href="/forgot-password" className="workspace-text-link">Reset password</Link></p>
          : <p className="text-stone-700">Self-service password recovery is unavailable for this account. If you lose access, contact your WorkSphere support contact or the administrator who set up your account. They can guide you through identity verification.</p>}
      </section>
      </div>
      <PasswordForm />
    </div> : isPending ? <p role="status">Loading account settings…</p>
      : <div className={panel}><p role="alert">Could not load account settings.</p><button type="button" className={secondary} onClick={() => void refetch()}>Try again</button></div>}
  </div>;
}
