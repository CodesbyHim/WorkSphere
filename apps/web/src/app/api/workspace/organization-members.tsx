"use client";

import { localDate } from "./work-dates";

import { WorkspaceAvatar, WorkspaceBadge, WorkspaceTableCell } from "./workspace-primitives";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { ApiError } from "@/lib/auth-client";
import { MemberConfirmation, type MemberAction } from "./member-confirmation";
import { adminButton, adminInput, adminPanel, OwnerAdministration } from "./organization-admin";
import { organizationMembers, organizationRoles, type OrganizationDetail, type OrganizationMember } from "./organization-queries";
import { invalidateWorkspaceQueries, isAccessError, useWorkspaceQuerySession, workspaceKeys } from "./workspace-query";

export function OrganizationMembers({ organizationId }: { organizationId: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [status, setStatus] = useState("");
  return <section className={`${adminPanel} space-y-5`}>
    <h1 ref={heading} tabIndex={-1} className="workspace-title">Organization members</h1>
    {status && <p role="status" className="rounded-lg bg-teal-50 p-3 text-teal-900">{status}</p>}
    <OwnerAdministration organizationId={organizationId}>{organization => <MemberDirectory
      key={organization.id} organization={organization} heading={heading} reportStatus={setStatus} />}</OwnerAdministration>
  </section>;
}

function MemberDirectory({ organization, heading, reportStatus }: {
  organization: OrganizationDetail;
  heading: RefObject<HTMLHeadingElement | null>;
  reportStatus: (message: string) => void;
}) {
  const session = useWorkspaceQuerySession();
  const client = useQueryClient();
  const [filters, setFilters] = useState({ search: "", role: "" });
  const [pages, setPages] = useState<(string | null)[]>([null]);
  const [action, setAction] = useState<MemberAction | null>(null);
  const [searchError, setSearchError] = useState("");
  const organizationId = organization.id;
  const members = useQuery(organizationMembers(session, organizationId, filters.search, filters.role, pages.at(-1) ?? null));
  const accessDenied = isAccessError(members.error);
  const incompatiblePage = pages.length > 1 && members.error instanceof ApiError && members.error.code === "INVALID_QUERY";
  const rows = accessDenied ? [] : members.data?.data ?? [];

  useEffect(() => {
    if (!accessDenied) return;
    client.removeQueries({ queryKey: workspaceKeys.administration(session, organizationId), type: "inactive" });
    void invalidateWorkspaceQueries(client, workspaceKeys.directory(session));
    void invalidateWorkspaceQueries(client, workspaceKeys.detail(session, organizationId));
  }, [accessDenied, client, organizationId, session]);

  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const search = String(fields.get("search") ?? "").trim().toLowerCase();
    if (search.length > 120) { setSearchError("Use 120 characters or fewer."); return; }
    setSearchError("");
    setFilters({ search, role: String(fields.get("role") ?? "") });
    setPages([null]);
  }

  function begin(kind: MemberAction["kind"], member: OrganizationMember, trigger: HTMLButtonElement) {
    reportStatus("");
    setAction({ kind, member, trigger });
  }

  return <div className="space-y-4">
    <p className="font-medium text-stone-700">{organization.name}</p>
    <form onSubmit={applyFilters} className="flex flex-wrap items-end gap-3">
      <div className="min-w-0 max-w-sm flex-1 basis-56">
        <label htmlFor="member-search" className="block text-sm font-medium">Search by name or email</label>
        <input id="member-search" name="search" type="search" maxLength={120} className={adminInput}
          aria-invalid={Boolean(searchError)} aria-describedby={searchError ? "member-search-error" : undefined} />
      </div>
      <div>
        <label htmlFor="member-role" className="block text-sm font-medium">Role</label>
        <select id="member-role" name="role" className={adminInput}>
          <option value="">All roles</option>
          {organizationRoles.map(role => <option key={role} value={role}>{role}</option>)}
        </select>
      </div>
      <button type="submit" className={adminButton}>Apply filters</button>
      {searchError && <p id="member-search-error" role="alert" className="w-full text-sm text-red-700">{searchError}</p>}
    </form>
    {members.isPending && <p role="status">Loading members…</p>}
    {members.isError && <div className="space-y-2">
      <p role="alert">{accessDenied ? "You no longer have access to the membership directory." :
        incompatiblePage ? "This page is no longer available. Return to the first page." : "Could not load members."}</p>
      {!accessDenied && <button type="button" className={adminButton}
        onClick={() => { if (incompatiblePage) setPages([null]); else void members.refetch(); }}>
        {incompatiblePage ? "First page" : "Try again"}
      </button>}
    </div>}
    {!members.isPending && !members.isError && !rows.length && <p role="status">{filters.search || filters.role
      ? "No members match these filters." : pages.length > 1 ? "No members on this page." : "There are no members to display."}</p>}
    {!!rows.length && <div className="workspace-directory-table" role="region" aria-label="Membership directory">
      <table role="table" className="workspace-data-table">
        <thead role="rowgroup">
          <tr role="row">{["Name", "Email", "Role", "Joined", "Account", "Actions"].map(label => <th scope="col" role="columnheader" key={label}>{label}</th>)}</tr>
        </thead>
        <tbody role="rowgroup">{rows.map(member => {
          const name = member.user.displayName;
          const self = member.id === organization.membership.id;
          return <tr key={member.id} role="row">
            <th scope="row" role="rowheader"><span className="workspace-row-identity"><WorkspaceAvatar name={name} /><span>{name}{self && <span className="block text-xs text-stone-600">You</span>}</span></span></th>
            <WorkspaceTableCell label="Email"><span translate="no">{member.user.normalizedEmail}</span></WorkspaceTableCell>
            <WorkspaceTableCell label="Role"><span className="capitalize">{member.role}</span></WorkspaceTableCell>
            <WorkspaceTableCell label="Joined"><time dateTime={member.joinedAt}>{localDate(member.joinedAt)}</time></WorkspaceTableCell>
            <WorkspaceTableCell label="Account"><WorkspaceBadge tone={member.enabled ? "success" : "neutral"}>{member.enabled ? "Enabled" : "Disabled"}</WorkspaceBadge></WorkspaceTableCell>
            <WorkspaceTableCell label="Actions" actions><div className="flex flex-wrap gap-1">
              {!self && <button type="button" className="workspace-text-button" aria-label={`Change role for ${name}`}
                onClick={event => begin("role", member, event.currentTarget)}>Change role</button>}
              <button type="button" className="workspace-text-button workspace-danger" aria-label={`Remove ${name}`}
                onClick={event => begin("remove", member, event.currentTarget)}>Remove</button>
              {!self && member.enabled && <button type="button" className="workspace-text-button" aria-label={`Transfer ownership to ${name}`}
                onClick={event => begin("transfer", member, event.currentTarget)}>Transfer ownership</button>}
            </div></WorkspaceTableCell>
          </tr>;
        })}</tbody>
      </table>
    </div>}
    {!accessDenied && (pages.length > 1 || members.data?.nextCursor) && <nav aria-label="Member pages" className="flex flex-wrap items-center gap-3">
      <button type="button" className={adminButton} disabled={pages.length === 1 || members.isPending}
        onClick={() => setPages(current => current.slice(0, -1))}>Previous</button>
      <span role="status" className="text-sm text-stone-700">Page {pages.length}</span>
      <button type="button" className={adminButton} disabled={!members.data?.nextCursor || members.isFetching}
        onClick={() => {
          const next = members.data?.nextCursor;
          if (next) setPages(current => current.at(-1) === next ? current : [...current, next]);
        }}>Next</button>
    </nav>}
    {action && !accessDenied && <MemberConfirmation
      action={action} organization={organization} close={() => setAction(null)} completed={reportStatus} fallbackFocus={heading} />}
  </div>;
}
