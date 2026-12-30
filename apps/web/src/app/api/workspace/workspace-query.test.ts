import { onlineManager } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/auth-client";
import { createWorkspaceQueryClient, workspaceKeys } from "./workspace-query";

const session = { userId: "user-1", generation: 1 };

afterEach(() => onlineManager.setOnline(true));

it("isolates session, organization and resource keys and normalizes page filters", () => {
  const client = createWorkspaceQueryClient();
  const key = workspaceKeys.projects(session, "org-1", 1000);
  client.setQueryData(key, "scoped result");
  expect(client.getQueryData(workspaceKeys.projects(session, "org-1", 100))).toBe("scoped result");
  expect(client.getQueryData(workspaceKeys.projects(session, "org-1"))).toBeUndefined();
  expect(client.getQueryData(workspaceKeys.projects(session, "org-2"))).toBeUndefined();
  expect(client.getQueryData(workspaceKeys.projects({ ...session, userId: "user-2" }, "org-1"))).toBeUndefined();
  expect(client.getQueryData(workspaceKeys.projects({ ...session, generation: 2 }, "org-1"))).toBeUndefined();
  expect(client.getQueryData(workspaceKeys.organizations(session))).toBeUndefined();
  client.clear();
});

it.each([0, 502, 503, 504])("bounds reads that fail with transient status %i to two retries", async (status) => {
  const client = createWorkspaceQueryClient();
  const queryFn = vi.fn().mockRejectedValue(new ApiError(status, "UNAVAILABLE"));
  await expect(client.fetchQuery({ queryKey: workspaceKeys.organizations(session), queryFn, retryDelay: 0 }))
    .rejects.toMatchObject({ status });
  expect(queryFn).toHaveBeenCalledTimes(3);
  client.clear();
});

it.each([400, 401, 403, 404, 409, 429, 500])("does not retry a read after status %i", async (status) => {
  const client = createWorkspaceQueryClient();
  const queryFn = vi.fn().mockRejectedValue(new ApiError(status, "REJECTED"));
  await expect(client.fetchQuery({ queryKey: workspaceKeys.organizations(session), queryFn }))
    .rejects.toMatchObject({ status });
  expect(queryFn).toHaveBeenCalledTimes(1);
  client.clear();
});

it("makes a write fail once while offline and never replays it on reconnect", async () => {
  const client = createWorkspaceQueryClient();
  client.mount();
  try {
    onlineManager.setOnline(false);
    const mutationFn = vi.fn().mockRejectedValue(new ApiError(0, "NETWORK_ERROR"));
    const write = client.getMutationCache().build(client, { mutationFn });
    await expect(write.execute(undefined)).rejects.toHaveProperty("status", 0);
    onlineManager.setOnline(true);
    await Promise.resolve();
    expect(mutationFn).toHaveBeenCalledTimes(1);
  } finally {
    client.unmount();
    client.clear();
  }
});
