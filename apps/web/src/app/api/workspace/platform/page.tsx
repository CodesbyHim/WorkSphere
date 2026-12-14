import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { apiOrigin } from "@/lib/api-origin";
import type { User } from "@/lib/auth-client";
import { PlatformDashboard } from "./platform-dashboard";

export const dynamic = "force-dynamic";

export default async function PlatformPage() {
  const inbound = await headers();
  let response: Response;
  try {
    response = await fetch(new URL("/api/v1/auth/me", apiOrigin()), {
      headers: { cookie: inbound.get("cookie") ?? "" }, cache: "no-store", redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    return <main role="alert" className="rounded-2xl border border-amber-200 bg-amber-50 p-6">Platform identity could not be verified. Try again when authentication is available.</main>;
  }
  if (response.status === 401) redirect("/login?next=%2Fapi%2Fworkspace%2Fplatform");
  if (!response.ok) return <main role="alert" className="rounded-2xl border border-amber-200 bg-amber-50 p-6">Platform identity could not be verified. Try again later.</main>;
  const { user } = await response.json() as { user: User };
  if (!user.platformAdmin) redirect("/api/workspace");

  let serviceAvailable: boolean;
  try {
    const health = await fetch(new URL("/health", apiOrigin()), {
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(2_500),
    });
    const payload = await health.json().catch(() => null) as { status?: unknown } | null;
    serviceAvailable = health.ok && payload?.status === "ok";
  } catch {
    serviceAvailable = false;
  }
  return <PlatformDashboard user={user} serviceAvailable={serviceAvailable} />;
}
