import { connection } from "next/server";
import { isCoreApiReady } from "@/lib/core-api";

export default async function HomePage() {
  await connection();
  const ready = await isCoreApiReady();
  return (
    <main className="grid min-h-dvh place-items-center px-5 py-12 sm:px-10 sm:py-20">
      <div className="w-full max-w-4xl rounded-3xl border border-stone-200 border-t-4 border-t-teal-700 bg-white px-6 py-12 shadow-sm sm:px-14 sm:py-16 lg:px-20 lg:py-24">
        <h1 className="text-4xl font-semibold tracking-tight sm:text-6xl lg:text-7xl">
          WorkSphere
        </h1>
        <p className="mt-5 max-w-xl text-lg leading-relaxed text-stone-700 sm:text-xl">
          A platform for teams to manage projects, automate workflows, and
          track delivery in one workspace.
        </p>
        <p className="mt-10 flex items-center gap-3 border-t border-stone-200 pt-6 text-sm font-medium text-stone-700">
          <span aria-hidden="true" className={`size-2 rounded-full ${ready ? "bg-teal-700" : "bg-amber-600"}`} />
          {ready ? "Core API ready" : "Core API unavailable"}
        </p>
      </div>
    </main>
  );
}
