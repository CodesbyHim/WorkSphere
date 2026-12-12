"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { apiRequest, ApiError, getSessionGeneration } from "@/lib/auth-client";
import { invalidateWorkspaceQueries, useWorkspaceQuerySession, workspaceKeys } from "./workspace-query";

const organizationSchema = z.object({
  name: z.string().trim()
    .min(1, "Enter an organization name.")
    .max(120, "Use 120 characters or fewer.")
    .refine(name => /[a-z0-9]/.test(name.toLowerCase()), "Include at least one letter A–Z or a number."),
});

type OrganizationInput = z.input<typeof organizationSchema>;
type OrganizationValues = z.output<typeof organizationSchema>;

function submissionError(error: unknown): { field: "name" | "root.server"; message: string; reconcile?: boolean } {
  if (error instanceof ApiError) {
    if (error.status === 400 && error.code === "INVALID_BODY") {
      return { field: "name", message: "Enter a valid organization name." };
    }
    if (error.status === 409 && error.code === "CONFLICT") {
      return { field: "name", message: "That name is already in use. Try a different name." };
    }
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

export function CreateOrganizationForm() {
  const client = useQueryClient();
  const session = useWorkspaceQuerySession();
  const submitting = useRef(false);
  const [succeeded, setSucceeded] = useState(false);
  const { register, handleSubmit, reset, setError, clearErrors, formState: { errors, isSubmitting } } =
    useForm<OrganizationInput, unknown, OrganizationValues>({
      resolver: zodResolver(organizationSchema),
      defaultValues: { name: "" },
    });

  const { mutateAsync, reset: resetMutation } = useMutation({
    mutationFn: async (values: OrganizationValues) => {
      await apiRequest("organizations", "POST", values);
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
          await mutateAsync(values);
          reset();
          setSucceeded(true);
        } catch (cause) {
          if (session.generation !== getSessionGeneration()) return;
          const { field, message, reconcile } = submissionError(cause);
          if (reconcile) await invalidateWorkspaceQueries(client, workspaceKeys.directory(session));
          if (session.generation !== getSessionGeneration()) return;
          setError(field, { type: "server", message }, { shouldFocus: field === "name" });
        }
      })(event);
    } finally {
      resetMutation();
      submitting.current = false;
    }
  }

  return <section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8">
    <h2 className="text-xl font-semibold">Create an organization</h2>
    <p className="mt-1 text-sm text-stone-600">You will be the owner of the new organization.</p>
    <form noValidate onSubmit={submit} className="mt-4 max-w-xl space-y-3">
      <div>
        <label htmlFor="organization-name" className="block text-sm font-medium">Organization name</label>
        <input id="organization-name" {...register("name")} required readOnly={isSubmitting}
          aria-invalid={Boolean(errors.name)} aria-describedby={errors.name ? "organization-name-error" : undefined}
          className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2" />
        {errors.name?.message && <p id="organization-name-error" role="alert" className="mt-1 text-sm text-red-700">{errors.name.message}</p>}
      </div>
      {errors.root?.server?.message && <p role="alert" className="text-sm text-red-700">{errors.root.server.message}</p>}
      <button type="submit" disabled={isSubmitting} className="rounded-lg bg-stone-900 px-4 py-2 font-medium text-white disabled:opacity-60">
        {isSubmitting ? "Creating…" : "Create organization"}
      </button>
      {succeeded && <p role="status" className="text-sm text-teal-800">Organization created. You can select it from the organization menu.</p>}
    </form>
  </section>;
}
