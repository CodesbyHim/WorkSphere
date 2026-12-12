"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { ApiError, apiRequest } from "@/lib/auth-client";
import { adminButton, adminInput, adminPrimary } from "./organization-admin";
import { TeamPages, useTeamPages } from "./team-pages";
import { teamApiPath, teamCandidates, type RosterEntry, type Team } from "./team-queries";
import { isAccessError, useWorkspaceQuerySession } from "./workspace-query";

type Change = (write: () => Promise<unknown>, completed: () => void) => Promise<void>;
type Actions = { change: Change; busy: boolean; error: string };

export function useTeamChange(refresh: () => Promise<unknown>, checkAccess: () => void) {
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const change: Change = async (write, completed) => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await write();
      completed();
      await refresh();
    } catch (cause) {
      const code = cause instanceof ApiError ? cause.code : "";
      const status = cause instanceof ApiError ? cause.status : 0;
      const message = {
        TEAM_NAME_TAKEN: "A team with this name already exists.",
        TEAM_CHANGED: "Another administrator changed the team name. Review the current name before saving.",
        TEAM_MEMBER_EXISTS: "This member is already on the team.",
        TEAM_ROSTER_CHANGED: "This member’s team assignment changed. Close the confirmation and review the current roster.",
      }[code];
      setError(message ?? (status === 404 ? "The selected team or member is no longer available."
        : status === 403 ? "Team administration is unavailable for your current access."
          : status === 0 || status >= 500 ? "The result could not be confirmed. Check the refreshed list before trying again."
            : "Could not save the change. Try again."));
      if (isAccessError(cause)) checkAccess();
      if (code !== "TEAM_NAME_TAKEN") await refresh();
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  return { change, busy, error, clearError: () => setError("") };
}

const nameSchema = z.object({
  name: z.string().trim().min(1, "Enter a team name.").max(120, "Use 120 characters or fewer.")
    .refine(name => !name.includes("\0"), "Enter a valid team name."),
});

export function TeamNameForm({ organizationId, team, actions, close, completed }: {
  organizationId: string; team?: Team; actions: Actions; close: () => void; completed: (status: string) => void;
}) {
  const inputId = useId();
  const [expectedName, setExpectedName] = useState(team?.name);
  const { register, handleSubmit, formState } = useForm<z.infer<typeof nameSchema>>({
    resolver: zodResolver(nameSchema), defaultValues: { name: team?.name ?? "" },
  });
  const needsReview = team && team.name !== expectedName;
  return <form aria-label={team ? "Rename team" : "Create team"} noValidate className="max-w-md space-y-3"
    onSubmit={handleSubmit(({ name }) => {
      if (needsReview) return;
      return actions.change(
        () => apiRequest(teamApiPath(organizationId, team?.id), team ? "PATCH" : "POST", team ? { name, expectedName } : { name }),
        () => completed(team ? "Team name saved." : "Team created."),
      );
    })}>
    <label htmlFor={inputId} className="block text-sm font-medium">Team name</label>
    <input id={inputId} {...register("name")} className={adminInput} readOnly={actions.busy}
      aria-invalid={Boolean(formState.errors.name)} aria-describedby={formState.errors.name ? `${inputId}-error` : undefined} />
    {formState.errors.name && <p role="alert" id={`${inputId}-error`} className="text-sm text-red-700">{formState.errors.name.message}</p>}
    {needsReview && <div className="space-y-2">
      <p role="status">Current team name is “{team.name}”. Your draft is still in the form.</p>
      <button type="button" className={adminButton} disabled={actions.busy}
        onClick={() => setExpectedName(team.name)}>Use current name as the reviewed value</button>
    </div>}
    {actions.error && <p role="alert" className="text-sm text-red-700">{actions.error}</p>}
    <div className="flex flex-wrap gap-2">
      <button type="submit" className={adminPrimary} disabled={actions.busy || formState.isSubmitting || needsReview}>
        {team ? "Save team name" : "Create team"}
      </button>
      <button type="button" className={adminButton} disabled={actions.busy} onClick={close}>Cancel</button>
    </div>
  </form>;
}

export function CandidatePicker({ organizationId, teamId, actions, close, completed, checkAccess }: {
  organizationId: string; teamId: string; actions: Actions; close: () => void; completed: (status: string) => void; checkAccess: () => void;
}) {
  const session = useWorkspaceQuerySession();
  const pages = useTeamPages();
  const query = useQuery(teamCandidates(session, organizationId, teamId, pages.filters));
  const denied = isAccessError(query.error);
  useEffect(() => { if (denied) checkAccess(); }, [checkAccess, denied]);
  return <section aria-label="Add team member" className="space-y-3">
    <h2 className="text-lg font-semibold">Add team member</h2>
    <TeamPages pages={pages} query={query} title="eligible members" searchLabel="Search eligible members" empty="No eligible members are available.">
      {rows => <ul className="divide-y divide-stone-200">{rows.map(member => <li key={member.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
        <span className="min-w-0 break-words">{member.user.displayName} <span className="capitalize text-stone-600">· {member.role}</span></span>
        <button type="button" className={adminButton} aria-label={`Add ${member.user.displayName}`} disabled={actions.busy}
          onClick={() => void actions.change(
            () => apiRequest(`${teamApiPath(organizationId, teamId)}/memberships`, "POST", { membershipId: member.id }),
            () => completed(`${member.user.displayName} was added to the team.`),
          )}>Add</button>
      </li>)}</ul>}
    </TeamPages>
    {actions.error && <p role="alert" className="text-sm text-red-700">{actions.error}</p>}
    <button type="button" className={adminButton} disabled={actions.busy} onClick={close}>Close member selection</button>
  </section>;
}

export function RosterRemoval({ team, row, actions, close, completed }: {
  team: Team; row: RosterEntry; actions: Actions; close: () => void; completed: (status: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const name = row.member.user.displayName;
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void actions.change(
      () => apiRequest(`${teamApiPath(team.organizationId, team.id)}/memberships/${row.memberId}`, "DELETE", {
        expectedJoinedAt: row.joinedAt,
      }),
      () => completed(`${name} was removed from the team.`),
    );
  }
  return <dialog ref={dialog} aria-labelledby={titleId} className="m-auto w-[min(90vw,30rem)] rounded-xl p-6 backdrop:bg-stone-900/40"
    onCancel={event => { event.preventDefault(); if (!actions.busy) close(); }}>
    <form onSubmit={submit} className="space-y-4">
      <h2 id={titleId} className="text-lg font-semibold">Remove team member</h2>
      <p>Remove {name} from {team.name}?</p>
      {actions.error && <p role="alert" className="text-sm text-red-700">{actions.error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={adminButton} disabled={actions.busy} onClick={close}>Cancel</button>
        <button type="submit" className={adminPrimary} disabled={actions.busy}>Confirm removal</button>
      </div>
    </form>
  </dialog>;
}
