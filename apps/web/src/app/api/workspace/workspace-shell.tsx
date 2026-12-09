"use client";

import { useEffect, useState, type ReactNode } from "react";
import { auth, type User } from "@/lib/auth-client";

export function WorkspaceShell({ user, children }: { user: User; children: ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const leave = () => window.location.replace("/login");
    window.addEventListener("worksphere-session-ended", leave);
    return () => window.removeEventListener("worksphere-session-ended", leave);
  }, []);
  async function logout() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await auth.logout();
    } catch {
      setError("Could not sign out. Please try again.");
      setBusy(false);
    }
  }
  return <div className="min-h-dvh md:flex">
    <aside className="border-b border-stone-200 bg-white p-5 md:min-h-dvh md:w-64 md:border-b-0 md:border-r md:p-7">
      <a href="/api/workspace" className="text-xl font-bold tracking-tight text-teal-800 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-teal-700">WorkSphere</a>
      <nav aria-label="Main navigation" className="mt-5 md:mt-10">
        <a href="/api/workspace" aria-current="page" className="block rounded-lg bg-teal-50 px-4 py-3 font-medium text-teal-900 focus-visible:outline-2 focus-visible:outline-teal-700">Workspace</a>
      </nav>
    </aside>
    <div className="min-w-0 flex-1">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-stone-200 bg-white px-5 py-4 sm:px-8">
        <div><p className="font-medium">{user.displayName}</p><p className="text-sm text-stone-600">{user.normalizedEmail}</p>{user.platformAdmin && <p className="text-xs text-stone-600">Platform administrator</p>}</div>
        <button type="button" onClick={logout} disabled={busy} className="rounded-lg border border-stone-300 px-4 py-2 font-medium hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 disabled:opacity-60">{busy ? "Signing out…" : "Sign out"}</button>
        {error && <p role="alert" className="w-full text-sm text-red-700">{error}</p>}
      </header>
      <main className="mx-auto max-w-6xl p-5 sm:p-8">{children}</main>
    </div>
  </div>;
}
