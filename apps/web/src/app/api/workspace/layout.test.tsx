import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

const { redirect, headerCookie } = vi.hoisted(() => ({ redirect: vi.fn(), headerCookie: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => ({ get: headerCookie }) }));
vi.mock("next/navigation", () => ({ redirect }));
vi.mock("@/lib/api-origin", () => ({ apiOrigin: () => new URL("http://127.0.0.1:4000") }));
vi.mock("./workspace-shell", () => ({ WorkspaceShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));

beforeEach(() => {
  redirect.mockReset();
  headerCookie.mockReturnValue("ws_access=synthetic");
});

it("redirects an unauthenticated direct request before rendering content", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
  redirect.mockImplementation(() => { throw new Error("redirected"); });
  const { default: Layout } = await import("./layout");
  await expect(Layout({ children: <p>Private content</p> })).rejects.toThrow("redirected");
  expect(redirect).toHaveBeenCalledWith("/login?next=%2Fapi%2Fworkspace");
});

it("renders content after server verification and forwards cookies", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ user: {
    id: "u1", normalizedEmail: "member@example.test", displayName: "Member", platformAdmin: false,
  } }), { status: 200 }));
  vi.stubGlobal("fetch", fetcher);
  const { default: Layout } = await import("./layout");
  const html = renderToStaticMarkup(await Layout({ children: <p>Private content</p> }));
  expect(html).toContain("Private content");
  expect(fetcher.mock.calls[0][1].headers.cookie).toBe("ws_access=synthetic");
  expect(fetcher.mock.calls[0][1].cache).toBe("no-store");
});
