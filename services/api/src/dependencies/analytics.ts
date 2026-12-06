import { z } from "zod";

const readyResponse = z.object({ status: z.literal("ready") });

export async function analyticsReady(baseUrl: string, requestId: string): Promise<boolean> {
  const response = await fetch(new URL("/ready", baseUrl), {
    headers: { "X-Request-Id": requestId },
    redirect: "error",
    signal: AbortSignal.timeout(1_000),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    return false;
  }
  return readyResponse.safeParse(await response.json()).success;
}
