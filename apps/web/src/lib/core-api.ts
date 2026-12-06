import "server-only";

export async function isCoreApiReady(): Promise<boolean> {
  try {
    const origin = new URL(process.env.CORE_API_BASE_URL ?? "http://127.0.0.1:4000");
    if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password ||
        origin.pathname !== "/" || origin.search || origin.hash) {
      return false;
    }
    const response = await fetch(new URL("/ready", origin), {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(3_000),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return false;
    }
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null && "status" in body && body.status === "ready";
  } catch {
    return false;
  }
}
