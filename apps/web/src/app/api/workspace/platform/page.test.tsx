import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

const { redirect, headerCookie } = vi.hoisted(() => ({ redirect: vi.fn(), headerCookie: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => ({ get: headerCookie }) }));
vi.mock("next/navigation", () => ({ redirect }));
vi.mock("@/lib/api-origin", () => ({ apiOrigin: () => new URL("http://127.0.0.1:4000") }));
vi.mock("./platform-dashboard", () => ({ PlatformDashboard: ({ user, serviceAvailable }: { user: { displayName: string }; serviceAvailable: boolean }) => <p>{user.displayName}:{String(serviceAvailable)}</p> }));

beforeEach(() => {
  redirect.mockReset();
  headerCookie.mockReturnValue("ws_access=synthetic");
});

it("redirects an ordinary authenticated user away from the platform dashboard", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ user: { platformAdmin: false } }), { status: 200 })));
  redirect.mockImplementation(() => { throw new Error("redirected"); });
  const { default: Page } = await import("./page");
  await expect(Page()).rejects.toThrow("redirected");
  expect(redirect).toHaveBeenCalledWith("/api/workspace");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("requires an authoritative platform flag and reports only safe liveness", async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ user: {
      id: "admin-1", normalizedEmail: "platform@example.test", displayName: "Platform Admin", platformAdmin: true,
    } }), { status: 200 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ status: "ok" }), { status: 200 }));
  vi.stubGlobal("fetch", fetcher);
  const { default: Page } = await import("./page");
  const html = renderToStaticMarkup(await Page());
  expect(html).toContain("Platform Admin:true");
  expect(fetcher.mock.calls[0][1].headers.cookie).toBe("ws_access=synthetic");
  expect(fetcher.mock.calls[1][0].toString()).toBe("http://127.0.0.1:4000/health");
  expect(fetcher.mock.calls[1][1].cache).toBe("no-store");
});

it("shows service availability as unavailable when liveness cannot be checked", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ user: { displayName: "Platform Admin", platformAdmin: true } }), { status: 200 }))
    .mockRejectedValueOnce(new Error("private diagnostic must not escape"));
  vi.stubGlobal("fetch", fetcher);
  const { default: Page } = await import("./page");
  const html = renderToStaticMarkup(await Page());
  expect(html).toContain("Platform Admin:false");
  expect(html).not.toContain("private diagnostic");
});
