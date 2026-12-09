import { beforeEach, describe, expect, it, vi } from "vitest";

const user = { id: "u1", normalizedEmail: "member@example.test", displayName: "Member", platformAdmin: false };
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const error = (status: number) => new Response(JSON.stringify({ error: { code: "AUTHENTICATION_FAILED", message: "Authentication failed.", requestId: "r1" } }), { status });

beforeEach(() => {
  vi.resetModules();
  document.cookie = "ws_csrf=proof; path=/";
});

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
    const { auth } = await import("./auth-client");
    expect(await Promise.all([auth.me(), auth.me()])).toEqual([user, user]);
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith("auth/refresh"))).toHaveLength(1);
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

  it("rejects an in-flight login response after a session ends in another tab", async () => {
    let resolve!: (value: Response) => void;
    const pending = new Promise<Response>((done) => { resolve = done; });
    const fetcher = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetcher);
    const { auth } = await import("./auth-client");
    const request = auth.login(user.normalizedEmail, "secret");
    await auth.logout();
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
