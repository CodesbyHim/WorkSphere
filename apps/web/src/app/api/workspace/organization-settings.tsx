"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { apiRequest, ApiError, getSessionGeneration } from "@/lib/auth-client";
import { adminInput, adminPanel, adminPrimary, OwnerAdministration, refreshAdministration } from "./organization-admin";
import type { OrganizationDetail } from "./organization-queries";
import { useWorkspaceQuerySession, workspaceKeys } from "./workspace-query";

const settingsSchema = (currentSlug: string) => z.object({
  name: z.string().trim().min(1, "Enter an organization name.").max(120, "Use 120 characters or fewer."),
  slug: z.string().trim().min(1, "Enter an organization slug.")
    .refine(value => value === currentSlug || value.length <= 100, "Use 100 characters or fewer.")
    .transform(value => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""))
    .refine(Boolean, "Include at least one letter A–Z or a number."),
});
type SettingsValues = z.infer<ReturnType<typeof settingsSchema>>;

export function OrganizationSettings({ organizationId }: { organizationId: string }) {
  return <section className={`${adminPanel} space-y-5`}>
    <h1 className="text-2xl font-semibold">Organization settings</h1>
    <OwnerAdministration organizationId={organizationId}>{organization => <SettingsForm key={organization.id} organization={organization} />}</OwnerAdministration>
  </section>;
}

function SettingsForm({ organization }: { organization: OrganizationDetail }) {
  const { id, name, slug, createdAt } = organization;
  const client = useQueryClient();
  const session = useWorkspaceQuerySession();
  const busy = useRef(false);
  const [saved, setSaved] = useState(false);
  const { register, handleSubmit, reset, setError, formState: { dirtyFields, errors, isDirty, isSubmitting } } =
    useForm<SettingsValues>({ resolver: zodResolver(settingsSchema(slug)), defaultValues: { name, slug } });
  const lastLoaded = useRef({ name, slug });
  useEffect(() => {
    if (!isDirty && (lastLoaded.current.name !== name || lastLoaded.current.slug !== slug)) {
      lastLoaded.current = { name, slug };
      reset({ name, slug });
    }
  }, [isDirty, name, reset, slug]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current) return;
    busy.current = true;
    setSaved(false);
    try {
      await handleSubmit(async values => {
        const changed = {
          ...(dirtyFields.name && values.name !== name ? { name: values.name } : {}),
          ...(dirtyFields.slug && values.slug !== slug ? { slug: values.slug } : {}),
        };
        if (!Object.keys(changed).length) { reset({ name, slug }); return; }
        try {
          const result = await apiRequest<{ organization: OrganizationDetail }>(`organizations/${id}`, "PATCH", changed);
          if (session.generation !== getSessionGeneration()) return;
          const updated = { name: result.organization.name, slug: result.organization.slug };
          client.setQueryData(workspaceKeys.detail(session, id), result.organization);
          lastLoaded.current = updated;
          reset(updated);
          setSaved(true);
          await refreshAdministration(client, session, id);
        } catch (cause) {
          if (session.generation !== getSessionGeneration()) return;
          if (cause instanceof ApiError && cause.status === 409) {
            setError("slug", { message: "That slug is already in use. Choose a different slug." }, { shouldFocus: true });
          } else if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
            setError("root.server", { message: "Your permission to edit this organization could not be verified." });
            await refreshAdministration(client, session, id);
          } else {
            setError("root.server", { message: "The change could not be confirmed. Review the current settings before trying again." });
            await refreshAdministration(client, session, id);
          }
        }
      })(event);
    } finally { busy.current = false; }
  }

  return <>
    <dl className="flex flex-wrap gap-x-10 gap-y-2 text-sm">
      <div><dt className="font-medium">Current name</dt><dd>{name}</dd></div>
      <div><dt className="font-medium">Current slug</dt><dd>{slug}</dd></div>
      <div><dt className="font-medium">Created</dt><dd>{new Date(createdAt).toLocaleDateString()}</dd></div>
    </dl>
    <form noValidate onSubmit={submit} className="max-w-xl space-y-4">
      <div>
        <label htmlFor="settings-name" className="block text-sm font-medium">Organization name</label>
        <input id="settings-name" required {...register("name")} readOnly={isSubmitting} className={adminInput}
          aria-invalid={Boolean(errors.name)} aria-describedby={errors.name ? "settings-name-error" : undefined} />
        {errors.name?.message && <p id="settings-name-error" role="alert" className="mt-1 text-sm text-red-700">{errors.name.message}</p>}
      </div>
      <div>
        <label htmlFor="settings-slug" className="block text-sm font-medium">Organization slug</label>
        <input id="settings-slug" required {...register("slug")} readOnly={isSubmitting} className={adminInput}
          aria-invalid={Boolean(errors.slug)} aria-describedby={errors.slug ? "settings-slug-error" : undefined} />
        {errors.slug?.message && <p id="settings-slug-error" role="alert" className="mt-1 text-sm text-red-700">{errors.slug.message}</p>}
      </div>
      {errors.root?.server?.message && <p role="alert" className="text-sm text-red-700">{errors.root.server.message}</p>}
      <button type="submit" disabled={isSubmitting || !isDirty} className={adminPrimary}>{isSubmitting ? "Saving…" : "Save settings"}</button>
      {saved && <p role="status" className="text-sm text-teal-800">Organization settings saved.</p>}
    </form>
    <Link className="inline-block font-medium text-teal-900 underline" href={`/api/workspace/organizations/${id}/members`}>Manage members</Link>
  </>;
}
