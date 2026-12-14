"use client";

import Link from "next/link";
import type { User } from "@/lib/auth-client";
import { useWorkspace } from "../workspace-context";
import { auth } from "@/lib/auth-client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

export function PlatformDashboard({ user, serviceAvailable }: { user: User; serviceAvailable: boolean }) {
  const router = useRouter();
  const [verified, setVerified] = useState(false);
  const [verificationFailed, setVerificationFailed] = useState(false);
  useEffect(() => {
    let active = true;
    let checking = false;
    const verify = () => {
      if (checking) return;
      checking = true;
      setVerified(false);
      void auth.me().then(current => {
        if (!active) return;
        if (current.id !== user.id || !current.platformAdmin) {
          router.replace("/api/workspace");
          return;
        }
        setVerificationFailed(false);
        setVerified(true);
      }).catch(() => {
        if (active) setVerificationFailed(true);
      }).finally(() => {
        checking = false;
      });
    };
    verify();
    window.addEventListener("focus", verify);
    window.addEventListener("pageshow", verify);
    return () => { active = false; window.removeEventListener("focus", verify); window.removeEventListener("pageshow", verify); };
  }, [router, user.id]);
  const { organizations, loading, error, refresh } = useWorkspace();
  if (!verified) return <section role={verificationFailed ? "alert" : "status"} className="rounded-2xl border border-stone-200 bg-white p-6">{verificationFailed ? "Platform identity could not be verified. Reload this page to try again." : "Verifying platform administrator access…"}</section>;
  return <div className="space-y-6">
    <section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8">
      <p className="text-sm font-medium uppercase tracking-wide text-teal-800">Platform administration</p>
      <h1 className="mt-2 text-2xl font-semibold">Platform administrator dashboard</h1>
      <p className="mt-3 text-stone-700">Signed in as {user.displayName} ({user.normalizedEmail})</p>
      <p className="mt-1 text-sm text-stone-600">Verified platform role: Platform administrator</p>
      <div className="mt-5 rounded-lg bg-stone-50 p-4 text-sm text-stone-700">Platform identity does not grant access to organization data. Organization workspaces below are available only through your separately verified membership and project grants.</div>
    </section>
    <section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8" aria-labelledby="service-status">
      <h2 id="service-status" className="text-xl font-semibold">Service availability</h2>
      <p className="mt-2 text-stone-700">Core API liveness: <strong>{serviceAvailable ? "Available" : "Unavailable"}</strong></p>
      <p className="mt-1 text-sm text-stone-600">This check exposes only the public health response; it contains no dependency diagnostics.</p>
    </section>
    <section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8" aria-labelledby="org-workspaces">
      <h2 id="org-workspaces" className="text-xl font-semibold">Your organization workspaces</h2>
      <p className="mt-1 text-sm text-stone-600">Only organizations where your account has an active membership are listed.</p>
      {loading && <p role="status" className="mt-4">Loading independently authorized workspaces…</p>}
      {error && <div className="mt-4"><p role="alert" className="text-red-700">{error}</p><button type="button" onClick={refresh} className="mt-2 rounded-lg border border-stone-300 px-4 py-2">Retry</button></div>}
      {!loading && !error && organizations.length === 0 && <p className="mt-4 rounded-lg bg-stone-50 p-4 text-stone-700">No organization memberships are available for this account.</p>}
      {!loading && !error && organizations.length > 0 && <ul className="mt-4 grid gap-3 sm:grid-cols-2">{organizations.map(organization => <li key={organization.id} className="rounded-xl border border-stone-200 p-4"><p className="font-semibold">{organization.name}</p><p className="mt-1 text-sm text-stone-600">Organization role: {organization.membership?.role}</p><Link className="mt-3 inline-block font-medium text-teal-900 underline" href={`/api/workspace/organizations/${organization.id}`}>Open authorized workspace</Link></li>)}</ul>}
    </section>
  </div>;
}
