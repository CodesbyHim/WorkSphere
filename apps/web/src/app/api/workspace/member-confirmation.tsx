"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { apiRequest, ApiError, getSessionGeneration } from "@/lib/auth-client";
import { adminButton, adminInput, adminPrimary, refreshAdministration } from "./organization-admin";
import { organizationRoles, reviewedMember, type OrganizationDetail, type OrganizationMember } from "./organization-queries";
import type { WorkspaceRole } from "./workspace-context";
import { useWorkspaceQuerySession } from "./workspace-query";

export type MemberAction = { kind: "role" | "remove" | "transfer"; member: OrganizationMember; trigger: HTMLButtonElement };
const headings = { role: "Change member role", remove: "Remove member", transfer: "Transfer ownership" };
const submitLabels = { role: "Confirm role change", remove: "Confirm removal", transfer: "Confirm ownership transfer" };

function describeFailure(cause: unknown) {
  if (cause instanceof ApiError) {
    if (cause.code === "CREDENTIAL_VERIFICATION_FAILED") return { message: "Could not verify your credentials. Enter your current password and try again." };
    if (cause.status === 429) return { message: "Too many attempts. Wait a minute before trying again." };
    if (cause.code === "AUTH_UNAVAILABLE") return { message: "Credential verification is temporarily unavailable. Try again shortly." };
    if (cause.code === "STALE_MEMBERSHIP" || cause.status === 404) {
      return { message: "Membership changed or is no longer available. Close this confirmation and review the directory.", refresh: true };
    }
    if (cause.status === 409) {
      return { message: "The organization’s ownership rules prevent this change. An enabled owner must remain in the organization." };
    }
    if ([401, 403].includes(cause.status)) {
      return { message: "Your access to perform this action could not be verified. Review your current organization access.", refresh: true };
    }
  }
  return { message: "The result could not be confirmed. Close this confirmation and check the directory before trying again.", refresh: true };
}

export function MemberConfirmation({ action, organization, close, completed, fallbackFocus }: {
  action: MemberAction;
  organization: OrganizationDetail;
  close: () => void;
  completed: (message: string) => void;
  fallbackFocus: RefObject<HTMLHeadingElement | null>;
}) {
  const { kind, member, trigger } = action;
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const removed = useRef(false);
  const [busy, setBusy] = useState(false);
  const [requiresReview, setRequiresReview] = useState(false);
  const [role, setRole] = useState<WorkspaceRole>(member.role);
  const [error, setError] = useState("");
  const client = useQueryClient();
  const session = useWorkspaceQuerySession();

  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    cancel.current?.focus();
    return () => {
      modal?.close();
      if (!removed.current && trigger.isConnected) trigger.focus();
      else fallbackFocus.current?.focus();
    };
  }, [trigger, fallbackFocus]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || requiresReview || (kind === "role" && (role === member.role || role === "owner"))) return;
    pending.current = true;
    setBusy(true);
    setError("");
    const base = `organizations/${organization.id}`;
    const path = `${base}/memberships/${member.id}`;
    const expected = reviewedMember(member);
    try {
      if (kind === "role") {
        await apiRequest(path, "PATCH", { role, expected });
      } else if (kind === "remove") {
        await apiRequest(path, "DELETE", { expected });
      } else {
        const input = passwordInput.current!;
        const password = input.value;
        input.value = "";
        await apiRequest(`${base}/ownership-transfer`, "POST", {
          membershipId: member.id,
          expected: {
            actorMembershipId: organization.membership.id,
            actor: reviewedMember({ ...organization.membership, enabled: true }),
            target: expected,
          },
          password,
        });
      }
      if (session.generation !== getSessionGeneration()) return;
      if (kind === "remove") removed.current = true;
      const message = kind === "transfer" ? `Ownership transferred to ${member.user.displayName}. Your role is now manager.`
        : kind === "remove" ? `${member.user.displayName} was removed from the organization.`
          : `${member.user.displayName}’s role changed to ${role}.`;
      completed(message);
      await refreshAdministration(client, session, organization.id);
      if (session.generation === getSessionGeneration()) close();
    } catch (cause) {
      if (session.generation !== getSessionGeneration()) return;
      const failure = describeFailure(cause);
      setError(failure.message);
      if (failure.refresh) {
        setRequiresReview(true);
        await refreshAdministration(client, session, organization.id);
      } else if (kind === "transfer") passwordInput.current?.focus();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <dialog ref={dialog} aria-labelledby="member-confirmation-title" aria-describedby="member-confirmation-description"
    className="m-auto w-[calc(100%_-_2rem)] max-w-md rounded-xl border border-stone-300 bg-white p-6 shadow-lg backdrop:bg-stone-900/50"
    onCancel={event => { event.preventDefault(); if (!pending.current) close(); }}>
    <h2 id="member-confirmation-title" className="text-xl font-semibold">{headings[kind]}</h2>
    <div id="member-confirmation-description" className="mt-2 space-y-2 text-sm text-stone-700">
      <p><strong>{member.user.displayName}</strong> ({member.user.normalizedEmail}) · Current role in {organization.name}: {member.role}.</p>
      {kind === "remove" && <p>This removes organization access, ends active project grants, removes the member from team rosters, and clears their affected open-task assignments.</p>}
      {kind === "transfer" && <p>This member will become an owner and your role will change to manager. Enter your current password to confirm.</p>}
    </div>
    <form onSubmit={submit} className="mt-4 space-y-4">
      {kind === "role" && <div>
        <label htmlFor="new-member-role" className="block text-sm font-medium">New role</label>
        <select id="new-member-role" value={role} onChange={event => setRole(event.target.value as WorkspaceRole)} disabled={busy || requiresReview} className={adminInput}>
          {member.role === "owner" && <option value="owner" disabled>Owner (current)</option>}
          {organizationRoles.filter(value => value !== "owner").map(value => <option key={value} value={value}>{value}</option>)}
        </select>
      </div>}
      {kind === "transfer" && <div>
        <label htmlFor="transfer-password" className="block text-sm font-medium">Current password</label>
        <input id="transfer-password" ref={passwordInput} type="password" autoComplete="current-password" required maxLength={256}
          readOnly={busy || requiresReview} aria-describedby={error ? "member-confirmation-error" : undefined} className={adminInput} />
      </div>}
      {error && <p id="member-confirmation-error" role="alert" className="text-sm text-red-700">{error}</p>}
      {busy && <p role="status" className="text-sm text-stone-700">Applying change…</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button ref={cancel} type="button" disabled={busy} onClick={close} className={adminButton}>Cancel</button>
        <button type="submit" disabled={busy || requiresReview || (kind === "role" && role === member.role)} className={adminPrimary}>{submitLabels[kind]}</button>
      </div>
    </form>
  </dialog>;
}
