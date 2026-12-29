import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { apiOrigin } from "@/lib/api-origin";
import type { User } from "@/lib/auth-client";
import { WorkspaceShell } from "./workspace-shell";
import "./workspace.css";

export const dynamic = "force-dynamic";

export default async function WorkspaceLayout({ children }: { children: ReactNode }) {
  const inbound = await headers();
  const cookie = inbound.get("cookie") ?? "";
  let response: Response;
  try {
    response = await fetch(new URL("/api/v1/auth/me", apiOrigin()), {
      headers: { cookie }, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8_000),
    });
  } catch {
    return <main role="alert" className="mx-auto max-w-xl p-8">Authentication service unavailable. Please try again.</main>;
  }
  if (response.status === 401) redirect("/login?next=%2Fapi%2Fworkspace");
  if (!response.ok) {
    return <main role="alert" className="mx-auto max-w-xl p-8">Authentication service unavailable. Please try again.</main>;
  }
  const { user } = await response.json() as { user: User };
  return <WorkspaceShell user={user}>{children}</WorkspaceShell>;
}
