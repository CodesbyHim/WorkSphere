"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { apiRequest, ApiError, getSessionGeneration } from "@/lib/auth-client";
import { invalidateWorkspaceQueries, useWorkspaceQuerySession, workspaceKeys } from "./workspace-query";
import type { Organization } from "./workspace-context";

const organizationSchema = z.object({
  slug: z.string().trim().max(100, "Use 100 characters or fewer.")
    .refine(value => !value || /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value), "Use lowercase letters, numbers and single hyphens."),
  name: z.string().trim()
    .min(1, "Enter an organization name.")
    .max(120, "Use 120 characters or fewer.")
    .refine(name => /[a-z0-9]/.test(name.toLowerCase()), "Include at least one letter A–Z or a number."),
});

type OrganizationInput = z.input<typeof organizationSchema>;
type OrganizationValues = z.output<typeof organizationSchema>;

function submissionError(error: unknown): { field: "name" | "slug" | "root.server"; message: string; reconcile?: boolean } {
  if (error instanceof ApiError) {
    if (error.status === 400 && error.code === "INVALID_BODY") {
      return { field: "name", message: "Enter a valid organization name." };
    }
    if (error.status === 409 && error.code === "CONFLICT") {
      return { field: "slug", message: "That workspace identifier is already in use. Choose another." };
    }
    if (error.code === "FIRST_ORGANIZATION_EXISTS") return { field: "root.server", message: "You already belong to an organization. Open your workspace to continue.", reconcile: true };
    if (error.code === "IDEMPOTENCY_CONFLICT") return { field: "root.server", message: "The saved request conflicts with these details. Review the form and try again." };
    if (error.code === "ORGANIZATION_CREATE_QUOTA") return { field: "root.server", message: "You have reached the organization creation limit. Try again later." };
    if (error.status === 401) return { field: "root.server", message: "Your session could not be verified. Try again." };
    if (error.status === 403 || error.status === 404) {
      return { field: "root.server", message: "You do not have access to create an organization." };
    }
    if (error.status === 429) return { field: "root.server", message: "Too many requests. Wait before trying again." };
    if (error.status === 0 || error.status >= 500) {
      return { field: "root.server", message: "Creation could not be confirmed. Check the organization selector before trying again.", reconcile: true };
    }
  }
  return { field: "root.server", message: "Could not create the organization. Try again." };
}

export function CreateOrganizationForm({ onCreated, first = false, displayName }: {
  onCreated?: (id: string) => boolean; first?: boolean; displayName?: string;
} = {}) {
  const client = useQueryClient();
  const session = useWorkspaceQuerySession();
  const retry = useRef<{ fingerprint: string; key: string } | null>(null);
  const storageKey = `worksphere.first-organization.${session.userId}`;
  function forgetRetry() {
    retry.current = null;
    try { sessionStorage.removeItem(storageKey); } catch { /* Storage may be unavailable. */ }
  }
  function operationKey(fingerprint: string) {
    if (!retry.current) {
      try {
        const value = sessionStorage.getItem(storageKey);
        if (value) retry.current = JSON.parse(value);
      } catch { /* Keep the in-memory retry path. */ }
    }
    if (retry.current?.fingerprint === fingerprint && typeof retry.current.key === "string") return retry.current.key;
    const key = crypto.randomUUID();
    retry.current = { fingerprint, key };
    try { sessionStorage.setItem(storageKey, JSON.stringify(retry.current)); } catch { /* Keep the in-memory key. */ }
    return key;
  }
  const submitting = useRef(false);
  const mounted = useRef(false);
  const [succeeded, setSucceeded] = useState(false);
  const [createdId, setCreatedId] = useState("");
  const { register, handleSubmit, reset, setError, clearErrors, formState: { errors, isSubmitting } } =
    useForm<OrganizationInput, unknown, OrganizationValues>({
      resolver: zodResolver(organizationSchema),
      defaultValues: { name: "", slug: "" },
    });

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const { mutateAsync, reset: resetMutation } = useMutation({
    mutationFn: ({ name, slug }: OrganizationValues) => {
      const input = { name, ...(slug ? { slug } : {}) };
      return first
        ? apiRequest<{ organization: Organization }>("organizations", "POST", { ...input, firstOrganization: true },
          { idempotencyKey: operationKey(JSON.stringify(input)) })
        : apiRequest<{ organization: Organization }>("organizations", "POST", input);
    },
    onSuccess: () => {
      if (session.generation === getSessionGeneration()) {
        return invalidateWorkspaceQueries(client, workspaceKeys.directory(session));
      }
    },
  });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setSucceeded(false);
    clearErrors();
    try {
      await handleSubmit(async (values) => {
        try {
          const { organization } = await mutateAsync(values);
          if (!mounted.current || session.generation !== getSessionGeneration()) return;
          if (first) forgetRetry();
          reset();
          setSucceeded(true);
          setCreatedId(organization.id);
          onCreated?.(organization.id);
        } catch (cause) {
          if (!mounted.current || session.generation !== getSessionGeneration()) return;
          if (first && cause instanceof ApiError && cause.code === "IDEMPOTENCY_CONFLICT") forgetRetry();
          const { field, message, reconcile } = submissionError(cause);
          if (reconcile) await invalidateWorkspaceQueries(client, workspaceKeys.directory(session));
          if (!mounted.current || session.generation !== getSessionGeneration()) return;
          setError(field, { type: "server", message }, { shouldFocus: field !== "root.server" });
        }
      })(event);
    } finally {
      resetMutation();
      submitting.current = false;
    }
  }

  return <section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8">
    <h1 className="text-xl font-semibold">{first ? "Create your first organization" : "Create an organization"}</h1>
    {first && displayName && <p className="mt-2 break-words">Welcome, {displayName}.</p>}
    <p className="mt-1 text-sm text-stone-600">An organization is where your team manages projects and tasks. You?ll be the owner.</p>
    <form noValidate onSubmit={submit} className="mt-4 max-w-xl space-y-3">
      <div>
        <label htmlFor="organization-name" className="block text-sm font-medium">Organization name</label>
        <input id="organization-name" {...register("name")} required readOnly={isSubmitting}
          aria-invalid={Boolean(errors.name)} aria-describedby={errors.name ? "organization-name-error" : undefined}
          className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2" />
        {errors.name?.message && <p id="organization-name-error" role="alert" className="mt-1 text-sm text-red-700">{errors.name.message}</p>}
      </div>
      <div>
        <label htmlFor="organization-slug" className="block text-sm font-medium">Workspace identifier (optional)</label>
        <input id="organization-slug" {...register("slug")} readOnly={isSubmitting}
          aria-invalid={Boolean(errors.slug)} aria-describedby="organization-slug-help"
          className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2" />
        <p id="organization-slug-help" className="mt-1 text-sm text-stone-600">Leave blank to generate one from your organization name. Availability is checked when you create the organization.</p>
        {errors.slug?.message && <p role="alert" className="mt-1 text-sm text-red-700">{errors.slug.message}</p>}
      </div>
      {errors.root?.server?.message && <p role="alert" className="text-sm text-red-700">{errors.root.server.message}</p>}
      <button type="submit" disabled={isSubmitting} className="rounded-lg bg-stone-900 px-4 py-2 font-medium text-white disabled:opacity-60">
        {isSubmitting ? "Creating…" : "Create organization"}
      </button>
      {succeeded && <p role="status" className="text-sm text-teal-800">Organization created. You can select it from the organization menu.</p>}
      {succeeded && createdId && onCreated && <button type="button" className="text-sm font-medium text-teal-800 underline"
        onClick={async () => {
          await invalidateWorkspaceQueries(client, workspaceKeys.directory(session));
          if (mounted.current && session.generation === getSessionGeneration() && !onCreated(createdId)) {
            setError("root.server", { message: "The new organization is temporarily unavailable. Try opening it again." });
          }
        }}>Open organization</button>}
    </form>
  </section>;
}
