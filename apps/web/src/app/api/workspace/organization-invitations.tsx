"use client";

import { localTimestamp } from "./work-dates";

import { WorkspaceBadge, WorkspaceTableCell } from "./workspace-primitives";

import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { apiRequest, ApiError } from "@/lib/auth-client";
import { adminButton, adminInput, adminPanel, adminPrimary, OwnerAdministration, refreshAdministration } from "./organization-admin";
import { organizationInvitations, type OrganizationInvitation } from "./organization-queries";
import { invalidateWorkspaceQueries, isAccessError, useWorkspaceQuerySession, workspaceKeys } from "./workspace-query";

const roles = ["manager", "member", "auditor"] as const;
const deliveryLabels = {
  queued: "Email queued", submitted: "Accepted by provider", delivered: "Delivered",
  failed: "Failed", bounced: "Bounced", uncertain: "Outcome uncertain", cancelled: "Cancelled", compacted: "History compacted",
} as const;
const invitationForm = z.object({
  email: z.string().trim().max(320).regex(/^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u, "Enter a valid email address."),
  role: z.enum(roles),
});

export function OrganizationInvitations({ organizationId }: { organizationId: string }) {
  return <section className={`${adminPanel} space-y-5`}>
    <h1 className="workspace-title">Organization invitations</h1>
    <OwnerAdministration organizationId={organizationId}>{organization => (
      <InvitationDirectory key={organization.id} organizationId={organization.id} name={organization.name} />
    )}</OwnerAdministration>
  </section>;
}

function InvitationDirectory({ organizationId, name }: { organizationId: string; name: string }) {
  const client = useQueryClient();
  const session = useWorkspaceQuerySession();
  const [pages, setPages] = useState<(string | null)[]>([null]);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copyState, setCopyState] = useState<"hidden" | "ready" | "manual">("hidden");
  const link = useRef("");
  const pending = useRef(false);
  const lifetime = useRef<AbortController>(null);
  const expiration = useRef<ReturnType<typeof setTimeout> | null>(null);
  const invitations = useQuery(organizationInvitations(session, organizationId, pages.at(-1) ?? null));
  const denied = isAccessError(invitations.error);
  const form = useForm<z.infer<typeof invitationForm>>({
    resolver: zodResolver(invitationForm), defaultValues: { email: "", role: "member" },
  });

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    function hideOnExit() { link.current = ""; setCopyState("hidden"); }
    window.addEventListener("pagehide", hideOnExit);
    window.addEventListener("worksphere-session-invalidated", hideOnExit);
    return () => {
      controller.abort();
      link.current = "";
      if (expiration.current) clearTimeout(expiration.current);
      window.removeEventListener("pagehide", hideOnExit);
      window.removeEventListener("worksphere-session-invalidated", hideOnExit);
    };
  }, []);

  useEffect(() => {
    if (!denied) return;
    link.current = "";
    setCopyState("hidden");
    void refreshAdministration(client, session, organizationId);
  }, [client, denied, organizationId, session]);

  function dismissLink() {
    link.current = "";
    setCopyState("hidden");
    if (expiration.current) clearTimeout(expiration.current);
  }

  async function copyLink() {
    const value = link.current;
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      if (value !== link.current) return;
      dismissLink();
      setNotice("Invitation link copied. Share it privately with the intended recipient.");
    } catch {
      if (value === link.current) setCopyState("manual");
    }
  }

  async function write(method: "POST" | "DELETE", fields?: z.infer<typeof invitationForm>, row?: OrganizationInvitation) {
    const signal = lifetime.current?.signal;
    if (pending.current || !signal || signal.aborted || denied) return;
    if (row && !window.confirm(`Revoke the invitation for ${row.normalizedEmail}? The recipient will lose access to this link.`)) return;
    pending.current = true;
    setBusy(true);
    setNotice("");
    setError("");
    if ((method === "POST" && link.current) || row) dismissLink();
    const path = `organizations/${organizationId}/invitations`;
    try {
      if (method === "POST") {
        const issued = await apiRequest<{ token?: string; invitationOrigin: string }>(path, "POST", fields, { signal });
        if (issued.token !== undefined) {
          const url = new URL("/invitations/accept", issued.invitationOrigin);
          if (!/^[A-Za-z0-9_-]{43}$/.test(issued.token) || !["https:", "http:"].includes(url.protocol) ||
              url.username || url.password) throw new Error("Invalid invitation response");
          url.hash = issued.token;
          link.current = url.href;
          setCopyState("ready");
          expiration.current = setTimeout(dismissLink, 5 * 60_000);
          setNotice("Invitation created. Copy the link now. You cannot retrieve it later.");
        } else {
          setNotice("Invitation created. The recipient should receive an email. Email delivery status is not available here; revoke and reissue if needed.");
        }
        form.reset();
        setPages([null]);
      } else {
        await apiRequest(`${path}/${row?.id}`, "DELETE", undefined, { signal });
        setNotice("Invitation revoked.");
      }
    } catch (cause) {
      if (signal.aborted) return;
      if (isAccessError(cause)) {
        setError("Your permission to manage invitations could not be confirmed.");
        void refreshAdministration(client, session, organizationId);
      } else if (cause instanceof ApiError && cause.status === 429) {
        setError("Too many attempts. Wait a minute before trying again.");
      } else if (cause instanceof ApiError && cause.status === 409) {
        setError(row ? "The invitation is no longer pending." :
          "The recipient already has access or a pending invitation. Review the directory.");
      } else if (cause instanceof ApiError && cause.status === 400) {
        setError("Review the recipient email and role.");
      } else {
        if (!row) setPages([null]);
        setError(row ? "Revocation could not be confirmed. Check the invitation’s status before trying again." :
          "Creation could not be confirmed. Check the directory before trying again. If a pending invitation was created, revoke it before issuing a new link.");
      }
    } finally {
      if (!signal.aborted) {
        pending.current = false;
        setBusy(false);
        await invalidateWorkspaceQueries(client, workspaceKeys.administration(session, organizationId));
      }
    }
  }

  if (denied) return <p role="alert">You no longer have access to the invitation directory.</p>;
  const rows = invitations.data?.data ?? [];
  return <div className="space-y-5">
    <p className="font-medium text-stone-700">{name}</p>
    <form method="post" noValidate onSubmit={form.handleSubmit(fields => write("POST", fields))}
      className="flex flex-wrap items-start gap-3">
      <div className="min-w-0 max-w-sm flex-1 basis-56">
        <label htmlFor="invite-email" className="block text-sm font-medium">Recipient email</label>
        <input id="invite-email" type="email" autoComplete="off" className={adminInput} maxLength={320}
          aria-invalid={Boolean(form.formState.errors.email)}
          aria-describedby={form.formState.errors.email ? "invite-email-error" : undefined}
          {...form.register("email")} />
        {form.formState.errors.email && <p id="invite-email-error" role="alert" className="mt-1 text-sm text-red-700">
          {form.formState.errors.email.message}</p>}
      </div>
      <div>
        <label htmlFor="invite-role" className="block text-sm font-medium">Role</label>
        <select id="invite-role" className={`${adminInput} capitalize`} {...form.register("role")}>
          {roles.map(role => <option value={role} key={role}>{role}</option>)}
        </select>
      </div>
      <button type="submit" className={`${adminPrimary} mt-6`} disabled={busy || form.formState.isSubmitting || copyState !== "hidden"}>
        Create invitation
      </button>
    </form>
    {notice && <p role="status" className="text-teal-800">{notice}</p>}
    {error && <p role="alert" className="text-red-700">{error}</p>}
    {copyState !== "hidden" && <div className="space-y-2 rounded-lg bg-teal-50 p-4">
      <button type="button" className={adminPrimary} onClick={() => void copyLink()}>Copy invitation link</button>{" "}
      <button type="button" className={adminButton} onClick={dismissLink}>Dismiss link</button>
      {copyState === "manual" && <div>
        <label htmlFor="manual-invitation-link" className="block text-sm">Copy this link manually</label>
        <textarea id="manual-invitation-link" readOnly value={link.current} autoComplete="off" spellCheck={false}
          className={adminInput} onFocus={event => event.currentTarget.select()} />
      </div>}
    </div>}
    {invitations.isPending && <p role="status">Loading invitations…</p>}
    {invitations.isError && <div className="space-y-2">
      <p role="alert">Could not load invitations.</p>
      <button type="button" className={adminButton} onClick={() => void invitations.refetch()}>Try again</button>
    </div>}
    {invitations.isSuccess && rows.length === 0 && <p role="status">No invitations on this page.</p>}
    {rows.length > 0 && <div className="workspace-directory-table" role="region" aria-label="Invitation directory">
      <table role="table" className="workspace-data-table">
        <thead role="rowgroup">
          <tr role="row">{["Recipient", "Role", "Sponsor", "Created", "Expires", "Status", "Actions"].map(label =>
            <th scope="col" role="columnheader" key={label}>{label}</th>)}</tr>
        </thead>
        <tbody role="rowgroup">{rows.map(row => <tr key={row.id} role="row">
          <th scope="row" role="rowheader" translate="no">{row.normalizedEmail}</th>
          <WorkspaceTableCell label="Role"><span className="capitalize">{row.offeredRole}</span></WorkspaceTableCell>
          <WorkspaceTableCell label="Sponsor">{row.sponsor.displayName}</WorkspaceTableCell>
          <WorkspaceTableCell label="Created"><time dateTime={row.createdAt}>{localTimestamp(row.createdAt)}</time></WorkspaceTableCell>
          <WorkspaceTableCell label="Expires"><time dateTime={row.expiresAt}>{localTimestamp(row.expiresAt)}</time></WorkspaceTableCell>
          <WorkspaceTableCell label="Status"><WorkspaceBadge tone={row.state === "accepted" ? "success" : row.state === "pending" ? "warning" : "neutral"}><span className="capitalize">{row.state}</span></WorkspaceBadge>
            <span className="block text-xs text-stone-600">{row.emailDeliveryStatus
              ? deliveryLabels[row.emailDeliveryStatus] : "No email delivery record"}</span></WorkspaceTableCell>
          <WorkspaceTableCell label="Actions" actions>{row.state === "pending" ?
            <button type="button" className="workspace-text-button workspace-danger disabled:opacity-50" disabled={busy} aria-label={`Revoke invitation for ${row.normalizedEmail}`}
              onClick={() => void write("DELETE", undefined, row)}>Revoke</button> : <span className="text-stone-600">None</span>}</WorkspaceTableCell>
        </tr>)}</tbody>
      </table>
    </div>}
    {(pages.length > 1 || invitations.data?.nextCursor) && <nav aria-label="Invitation pages" className="flex items-center gap-3">
      <button type="button" className={adminButton} disabled={pages.length <= 1 || invitations.isFetching}
        onClick={() => setPages(current => current.slice(0, -1))}>Previous</button>
      <span>Page {pages.length}</span>
      <button type="button" className={adminButton} disabled={!invitations.data?.nextCursor || invitations.isFetching}
        onClick={() => {
          const next = invitations.data?.nextCursor;
          if (next) setPages(current => current.at(-1) === next ? current : [...current, next]);
        }}>Next</button>
    </nav>}
  </div>;
}
