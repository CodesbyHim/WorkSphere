import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const user = { id: "u1", normalizedEmail: "member@example.test", displayName: "Member", platformAdmin: false };
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const error = (status: number) => new Response(JSON.stringify({ error: { code: "AUTHENTICATION_FAILED", message: "Authentication failed.", requestId: "r1" } }), { status });

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("BroadcastChannel", undefined);
  document.cookie = "ws_csrf=proof; path=/";
});
afterEach(() => vi.unstubAllGlobals());

describe("browser API client", () => {
  it("logs in and sends JSON without browser storage", async () => {
    const fetcher = vi.fn().mockResolvedValue(ok({ user }));
    vi.stubGlobal("fetch", fetcher);
    const { auth } = await import("./auth-client");
    expect(await auth.login(user.normalizedEmail, "secret")).toEqual(user);
    expect(fetcher).toHaveBeenCalledWith("/api/v1/auth/login", expect.objectContaining({
      credentials: "include", body: JSON.stringify({ email: user.normalizedEmail, password: "secret" }),
    }));
  });

  it("streams attachment bytes through the authenticated same-origin client with CSRF proof", async () => {
    const fetcher = vi.fn().mockResolvedValue(ok({ attachment: { id: "file-1" } }));
    vi.stubGlobal("fetch", fetcher);
    const { apiUpload } = await import("./auth-client");
    const file = new File([new Uint8Array([0, 255, 10])], "data.csv", { type: "text/csv" });
    await expect(apiUpload("organizations/o/projects/p/tasks/t/attachments", file, file.name, "text/csv"))
      .resolves.toEqual({ attachment: { id: "file-1" } });
    expect(fetcher).toHaveBeenCalledWith("/api/v1/organizations/o/projects/p/tasks/t/attachments", expect.objectContaining({
      method: "POST", body: file, credentials: "include", cache: "no-store",
      headers: expect.objectContaining({ "Content-Type": "application/octet-stream", "X-CSRF-Token": "proof",
        "X-Attachment-Filename": "data.csv", "X-Attachment-Media-Type": "text/csv" }),
    }));
  });

  it("preserves invalid credential status and request ID", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(error(401)));
    const { auth } = await import("./auth-client");
    await expect(auth.login("bad@example.test", "wrong")).rejects.toMatchObject({ status: 401, requestId: "r1" });
  });

  it("reports a network failure without exposing details", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("secret transport detail")));
    const { auth } = await import("./auth-client");
    await expect(auth.me()).rejects.toMatchObject({ status: 0, message: "Unable to connect. Try again." });
  });

  it("restores a current session", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok({ user })));
    const { auth } = await import("./auth-client");
    expect(await auth.me()).toEqual(user);
  });

  it("shares a refresh and retries read requests once", async () => {
    let meCalls = 0;
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith("auth/me")) return ++meCalls <= 2 ? error(401) : ok({ user });
      if (url.endsWith("auth/refresh")) return new Response(null, { status: 204 });
      throw new Error("unexpected request");
    });
    vi.stubGlobal("fetch", fetcher);
    const { auth, getSessionGeneration } = await import("./auth-client");
    const generation = getSessionGeneration();
    expect(await Promise.all([auth.me(), auth.me()])).toEqual([user, user]);
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith("auth/refresh"))).toHaveLength(1);
    expect(getSessionGeneration()).toBe(generation);
  });

  it("does not recurse after failed refresh", async () => {
    const fetcher = vi.fn(async (url: string) => url.endsWith("auth/refresh") ? error(401) : error(401));
    vi.stubGlobal("fetch", fetcher);
    const { auth } = await import("./auth-client");
    await expect(auth.me()).rejects.toMatchObject({ status: 401 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("retries a read only once after successful refresh", async () => {
    const fetcher = vi.fn(async (url: string) => url.endsWith("auth/refresh")
      ? new Response(null, { status: 204 }) : error(401));
    vi.stubGlobal("fetch", fetcher);
    const { auth } = await import("./auth-client");
    await expect(auth.me()).rejects.toMatchObject({ status: 401 });
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith("auth/refresh"))).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("keeps transient refresh failures distinct from session expiry", async () => {
    const fetcher = vi.fn(async (url: string) => url.endsWith("auth/refresh")
      ? new Response(JSON.stringify({ error: { code: "AUTH_UNAVAILABLE" } }), { status: 503 }) : error(401));
    vi.stubGlobal("fetch", fetcher);
    const ended = vi.fn();
    window.addEventListener("worksphere-session-ended", ended);
    const { auth } = await import("./auth-client");
    await expect(auth.me()).rejects.toMatchObject({ status: 503 });
    expect(ended).not.toHaveBeenCalled();
    window.removeEventListener("worksphere-session-ended", ended);
  });

  it("does not refresh authorization failures or replay mutations", async () => {
    const fetcher = vi.fn().mockResolvedValue(error(403));
    vi.stubGlobal("fetch", fetcher);
    const { apiRequest } = await import("./auth-client");
    await expect(apiRequest("organizations")).rejects.toMatchObject({ status: 403 });
    await expect(apiRequest("organizations", "POST", {})).rejects.toMatchObject({ status: 403 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("refreshes after an expired mutation without replaying its body", async () => {
    const fetcher = vi.fn(async (url: string) => url.endsWith("auth/refresh")
      ? new Response(null, { status: 204 }) : error(401));
    vi.stubGlobal("fetch", fetcher);
    const { apiRequest } = await import("./auth-client");
    await expect(apiRequest("organizations", "POST", { name: "Synthetic" })).rejects.toMatchObject({ status: 401 });
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith("organizations"))).toHaveLength(1);
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith("auth/refresh"))).toHaveLength(1);
  });

  it("sends CSRF proof for logout and ends frontend session", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetcher);
    const { auth } = await import("./auth-client");
    await auth.logout();
    expect(fetcher.mock.calls[0][1].headers["X-CSRF-Token"]).toBe("proof");
  });

  it("ends the workspace session after password change clears the CSRF cookie", async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith("auth/me")) return ok({ user });
      document.cookie = "ws_csrf=; path=/; max-age=0";
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal("fetch", fetcher);
    const ended = vi.fn();
    window.addEventListener("worksphere-session-ended", ended);
    try {
      const { auth, getSessionGeneration } = await import("./auth-client");
      await auth.verifyWorkspace(user.id, new AbortController().signal);
      const generation = getSessionGeneration();
      await auth.changePassword("synthetic-current", "synthetic-replacement");
      expect(fetcher).toHaveBeenLastCalledWith("/api/v1/auth/account/password", expect.objectContaining({ method: "POST",
        headers: expect.objectContaining({ "X-CSRF-Token": "proof" }) }));
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(getSessionGeneration()).toBe(generation + 1);
      expect(ended).toHaveBeenCalledOnce();
    } finally { window.removeEventListener("worksphere-session-ended", ended); }
  });

  it("keeps a valid session on failed password confirmation and never replays the secret body", async () => {
    const fetcher = vi.fn(async (url: string) => url.endsWith("auth/me") ? ok({ user }) : error(401));
    vi.stubGlobal("fetch", fetcher);
    const { auth, getSessionGeneration } = await import("./auth-client");
    const generation = getSessionGeneration();
    await expect(auth.changePassword("synthetic-wrong", "synthetic-replacement")).rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/v1/auth/account/password", "/api/v1/auth/me"]);
    expect(getSessionGeneration()).toBe(generation);
  });

  it("rejects a stale in-flight response after logout", async () => {
    let resolve!: (value: Response) => void;
    const pending = new Promise<Response>((done) => { resolve = done; });
    vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(pending).mockResolvedValue(new Response(null, { status: 204 })));
    const { auth } = await import("./auth-client");
    const request = auth.me();
    await auth.logout();
    resolve(ok({ user }));
    await expect(request).rejects.toMatchObject({ code: "SESSION_ENDED" });
  });

  it("aborts the transport and avoids starting refresh for an obsolete caller", async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
    vi.stubGlobal("fetch", fetcher);
    const { apiRequest } = await import("./auth-client");
    const controller = new AbortController();
    const request = apiRequest("organizations", "GET", undefined, { signal: controller.signal });
    controller.abort();
    finish(error(401));
    await expect(request).rejects.toHaveProperty("name", "AbortError");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not replay an aborted read after a shared refresh", async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn((url: string) => url.endsWith("auth/refresh")
      ? new Promise<Response>(resolve => { finish = resolve; }) : Promise.resolve(error(401)));
    vi.stubGlobal("fetch", fetcher);
    const { apiRequest } = await import("./auth-client");
    const controller = new AbortController();
    const request = apiRequest("organizations", "GET", undefined, { signal: controller.signal });
    await vi.waitFor(() => expect(finish).toBeDefined());
    controller.abort();
    finish(new Response(null, { status: 204 }));
    await expect(request).rejects.toHaveProperty("name", "AbortError");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("rejects an old response when a cross-tab replacement cookie arrives before the session event", async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn()
      .mockResolvedValueOnce(ok({ user }))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    vi.stubGlobal("fetch", fetcher);
    const { apiRequest, auth, getSessionGeneration } = await import("./auth-client");
    await auth.verifyWorkspace(user.id, new AbortController().signal);
    const generation = getSessionGeneration();
    const request = apiRequest("organizations");
    document.cookie = "ws_csrf=other-session; path=/";
    finish(ok({ data: ["other identity"] }));
    await expect(request).rejects.toHaveProperty("code", "SESSION_ENDED");
    expect(getSessionGeneration()).toBe(generation + 1);
  });

  it("recognizes a cross-tab login via the storage fallback without persisting session data", async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
    vi.stubGlobal("fetch", fetcher);
    const { apiRequest, getSessionGeneration } = await import("./auth-client");
    const generation = getSessionGeneration();
    const request = apiRequest("organizations");
    window.dispatchEvent(new StorageEvent("storage", { key: "worksphere-session", newValue: "login" }));
    finish(error(401));
    await expect(request).rejects.toHaveProperty("code", "SESSION_ENDED");
    expect(getSessionGeneration()).toBe(generation + 1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem("worksphere-session")).toBeNull();
  });

  it("rejects an in-flight login response after a session ends in another tab", async () => {
    let resolve!: (value: Response) => void;
    const pending = new Promise<Response>((done) => { resolve = done; });
    const fetcher = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetcher);
    const { auth } = await import("./auth-client");
    const request = auth.login(user.normalizedEmail, "secret");
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    window.dispatchEvent(new StorageEvent("storage", { key: "worksphere-session", newValue: "logout" }));
    resolve(ok({ user }));
    await expect(request).rejects.toMatchObject({ code: "SESSION_ENDED" });
  });

  it("limits return destinations to the workspace", async () => {
    const { safeDestination } = await import("./auth-client");
    expect(safeDestination("/api/workspace?view=mine")).toBe("/api/workspace?view=mine");
    expect(safeDestination("//example.test")).toBe("/api/workspace");
    expect(safeDestination("/api/workspace-evil")).toBe("/api/workspace");
  });
});
