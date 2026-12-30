"use client";

import Link from "next/link";
import type { User } from "@/lib/auth-client";
import { useWorkspace } from "../workspace-context";
import { auth } from "@/lib/auth-client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { WorkspaceBadge, WorkspaceIcon } from "../workspace-primitives";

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
  if (!verified) return <section role={verificationFailed ? "alert" : "status"} className="workspace-notice" data-error={verificationFailed}>{verificationFailed ? "Platform identity could not be verified. Reload this page to try again." : "Verifying platform administrator access…"}</section>;
  return <div className="workspace-page-stack">
    <section className="workspace-hero">
      <div className="min-w-0">
        <h1>Platform administrator dashboard</h1>
        <p>Signed in as {user.displayName} (<span translate="no">{user.normalizedEmail}</span>)</p>
        <p>Organization data requires separate memberships and project grants.</p>
      </div>
      <WorkspaceBadge tone="success">Verified platform role</WorkspaceBadge>
    </section>
    <section className="workspace-surface" aria-labelledby="service-status">
      <h2 id="service-status" className="workspace-section-title">Service availability</h2>
      <p className="mt-2 flex flex-wrap items-center gap-2 text-stone-700"><WorkspaceIcon name="activity" />Core API liveness
        <WorkspaceBadge tone={serviceAvailable ? "success" : "danger"}>{serviceAvailable ? "Available" : "Unavailable"}</WorkspaceBadge></p>
      <p className="mt-1 text-sm text-stone-600">This check exposes only the public health response; it contains no dependency diagnostics.</p>
    </section>
    <section className="workspace-surface" aria-labelledby="org-workspaces">
      <h2 id="org-workspaces" className="workspace-section-title">Your organization workspaces</h2>
      <p className="mt-1 text-sm text-stone-600">Only organizations where your account has an active membership are listed.</p>
      {loading && <p role="status" className="mt-4">Loading independently authorized workspaces…</p>}
      {error && <div className="mt-4"><p role="alert" className="workspace-notice" data-error="true">{error}</p><button type="button" onClick={refresh} className="workspace-header-button mt-2">Retry</button></div>}
      {!loading && !error && organizations.length === 0 && <p className="workspace-empty">No organization memberships are available for this account.</p>}
      {!loading && !error && organizations.length > 0 && <ul className="workspace-admin-list mt-4">{organizations.map(organization => <li key={organization.id}><div><p className="font-semibold">{organization.name}</p><p className="mt-1 text-sm text-stone-600 capitalize">{organization.membership?.role}</p></div><Link className="workspace-text-button" href={`/api/workspace/organizations/${organization.id}`}>Open authorized workspace<WorkspaceIcon name="arrow" size={16} /></Link></li>)}</ul>}
    </section>
  </div>;
}
