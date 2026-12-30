"use client";

import { WorkspaceAvatar, WorkspaceBadge } from "./workspace-primitives";

import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { ApiError, apiRequest } from "@/lib/auth-client";
import { adminButton, adminInput, adminPanel, adminPrimary } from "./organization-admin";
import { useProjectPeople, type Candidate, type Grant } from "./project-people";
import { TeamPages, useTeamPages } from "./team-pages";
import { isAccessError } from "./workspace-query";
import { useWorkspace } from "./workspace-context";

const grantSchema = z.object({ membershipId: z.uuid("Select a member.") });

export function ProjectAccess({ base, reload }: { base: string; reload: () => void }) {
  const [open, setOpen] = useState(false);
  return <section id="project-access" aria-label="Project access" className={adminPanel}>
    <h2 className="workspace-section-title">Project access</h2>
    <button type="button" className={adminButton + " mt-3"} aria-expanded={open}
      onClick={() => setOpen(!open)}>{open ? "Close access settings" : "Manage project access"}</button>
    {open && <AccessDirectory base={base} reload={reload} />}
  </section>;
}

function AccessDirectory({ base, reload }: { base: string; reload: () => void }) {
  const { refresh } = useWorkspace();
  const current = useTeamPages();
  const available = useTeamPages();
  const grants = useProjectPeople<Grant>(base, "grants", current.filters);
  const candidates = useProjectPeople<Candidate>(base, "grant-candidates", available.filters);
  const [review, setReview] = useState<Grant | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [denied, setDenied] = useState(false);
  const pending = useRef(false);
  const form = useForm({ resolver: zodResolver(grantSchema), shouldUnregister: true, defaultValues: { membershipId: "" } });

  async function change(target: Grant | string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      if (typeof target === "string") {
        await apiRequest(base + "/grants", "POST", { membershipId: target });
        setMessage("Project access granted.");
      } else {
        await apiRequest(base + "/grants/" + target.memberId, "DELETE", { expectedGrantedAt: target.grantedAt });
        setMessage("Project access revoked.");
      }
    } catch (cause) {
      const status = cause instanceof ApiError ? cause.status : 0;
      if (cause instanceof ApiError && cause.code === "FORBIDDEN") setDenied(true);
      setError(status === 409 || status === 404 ? "Access or membership changed. Review the refreshed lists."
        : "Could not confirm this change. Check current access before trying again.");
    } finally {
      form.reset();
      setReview(null);
      pending.current = false;
      setBusy(false);
      refresh();
      reload();
    }
  }

  if (denied || isAccessError(grants.error) || isAccessError(candidates.error)) {
    return <p role="alert">Project access settings are no longer available.</p>;
  }
  return <div className="mt-5 space-y-6">
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
    <section aria-label="Grant access" className="space-y-3">
      <h3 className="font-semibold">Grant access</h3>
      <TeamPages pages={available} query={candidates} title="eligible members" searchLabel="Find organization members"
        empty="No eligible members remain.">{rows =>
        <form key={JSON.stringify(available.filters)} className="space-y-3" onSubmit={form.handleSubmit(({ membershipId }) => {
          if (rows.some(row => row.memberId === membershipId)) void change(membershipId);
          else form.setError("membershipId", { message: "Select a current member." });
        })}>
          <label className="block">Eligible member<select {...form.register("membershipId")} className={adminInput}>
            <option value="">Select a member</option>
            {rows.map(row => <option key={row.memberId} value={row.memberId}>{row.displayName} · {row.role}</option>)}
          </select></label>
          {form.formState.errors.membershipId && <p role="alert">{form.formState.errors.membershipId.message}</p>}
          <button className={adminPrimary} disabled={busy || candidates.isFetching}>Grant project access</button>
        </form>}
      </TeamPages>
    </section>
    <section aria-label="Project members" className="space-y-3">
      <h3 className="font-semibold">Project members</h3>
      <TeamPages pages={current} query={grants} title="project members" searchLabel="Find project members"
        empty="No current grants.">{rows =>
        <ul className="divide-y divide-stone-200">{rows.map(row => <li key={row.memberId}
          className="flex flex-wrap items-center justify-between gap-3 py-3">
          <div className="workspace-row-identity min-w-0"><WorkspaceAvatar name={row.member.user.displayName} /><div className="min-w-0"><strong>{row.member.user.displayName}</strong>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-sm"><span className="capitalize">{row.member.role}</span><WorkspaceBadge tone={row.member.user.enabled ? "success" : "neutral"}>{row.member.user.enabled ? "Enabled" : "Disabled"}</WorkspaceBadge>
              <time dateTime={row.grantedAt}>Granted {new Date(row.grantedAt).toLocaleString()}</time></div>
          </div>
          </div>
          <button className="workspace-text-button workspace-danger disabled:opacity-50" disabled={busy} aria-label={"Revoke access for " + row.member.user.displayName}
            onClick={() => setReview(row)}>Revoke access</button>
        </li>)}</ul>}
      </TeamPages>
    </section>
    {review && <Confirmation grant={review} busy={busy} cancel={() => setReview(null)} confirm={() => void change(review)} />}
  </div>;
}

function Confirmation({ grant, busy, cancel, confirm }: { grant: Grant; busy: boolean; cancel: () => void; confirm: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} aria-labelledby="revoke-heading" onCancel={event => { event.preventDefault(); if (!busy) cancel(); }}
    className="workspace-dialog space-y-4">
    <h3 id="revoke-heading" className="break-words text-lg font-semibold">Revoke project access for {grant.member.user.displayName}?</h3>
    <p>This clears open task assignments in this project. Organization membership, teams and other projects are unchanged.</p>
    <div className="flex flex-wrap gap-3">
      <button className={adminButton} disabled={busy} onClick={cancel}>Cancel</button>
      <button className="workspace-destructive-action disabled:opacity-50" disabled={busy} onClick={confirm}>Confirm revocation</button>
    </div>
  </dialog>;
}
