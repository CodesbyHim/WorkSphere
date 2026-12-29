import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@/lib/api-origin", () => ({ apiOrigin: () => new URL("http://127.0.0.1:4000") }));
const context = { params: Promise.resolve({ path: ["auth", "login"] }) };

beforeEach(() => vi.unstubAllGlobals());

it("rejects cross-origin mutations before forwarding credentials", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const { POST } = await import("./[...path]/route");
  const request = new NextRequest("http://localhost:3000/api/v1/auth/login", {
    method: "POST", headers: { origin: "http://evil.test", "content-type": "application/json" }, body: "{}",
  });
  expect((await POST(request, context)).status).toBe(403);
  expect(fetcher).not.toHaveBeenCalled();
});

it("forwards cookies and CSRF proof and returns session cookies", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, {
    status: 204, headers: { "Set-Cookie": "ws_csrf=proof; Path=/; SameSite=Lax", "X-Request-Id": "r1" },
  }));
  vi.stubGlobal("fetch", fetcher);
  const { POST } = await import("./[...path]/route");
  const request = new NextRequest("http://localhost:3000/api/v1/auth/login", {
    method: "POST", headers: { host: "localhost:3000", origin: "http://localhost:3000", cookie: "ws_csrf=proof",
      "x-csrf-token": "proof", "content-type": "application/json" }, body: "{}",
  });
  const response = await POST(request, context);
  expect(response.status).toBe(204);
  expect(response.headers.get("set-cookie")).toContain("ws_csrf=proof");
  expect(response.headers.get("x-request-id")).toBe("r1");
  expect(fetcher.mock.calls[0][1].headers.get("cookie")).toBe("ws_csrf=proof");
  expect(fetcher.mock.calls[0][1].headers.get("x-csrf-token")).toBe("proof");
});

it("accepts the trusted loopback Host when Next normalizes its request URL", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: {
    code: "AUTHENTICATION_FAILED", requestId: "r2",
  } }), { status: 401, headers: { "Content-Type": "application/json", "X-Request-Id": "r2" } }));
  vi.stubGlobal("fetch", fetcher);
  const { POST } = await import("./[...path]/route");
  const request = new NextRequest("http://127.0.0.1:3000/api/v1/auth/login", {
    method: "POST", headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000",
      "content-type": "application/json" }, body: "{}",
  });
  const response = await POST(request, context);
  expect(response.status).toBe(401);
  expect(response.headers.get("x-request-id")).toBe("r2");
  expect(fetcher).toHaveBeenCalledOnce();
});

it.each([
  ["auth", "invitations", "provision"],
  ["auth", "account", "password"],
  ["auth", "account", "email-verification", "complete"],
  ["auth", "registration", "request"],
  ["auth", "registration", "check"],
  ["auth", "registration", "complete"],
  ["auth", "password-reset", "request"],
  ["auth", "password-reset", "check"],
  ["auth", "password-reset", "complete"],
].map(path => ({ path })))("rejects oversized bodies at $path before forwarding credentials", async ({ path }) => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const { POST } = await import("./[...path]/route");
  for (const contentLength of [undefined, "4097"]) {
    const context = { params: Promise.resolve({ path }) };
    const headers = new Headers({ host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json" });
    if (contentLength) headers.set("content-length", contentLength);
    const request = new NextRequest(`http://localhost:3000/api/v1/${path.join("/")}`, {
      method: "POST", headers, body: " ".repeat(4097),
    });
    const response = await POST(request, context);
    expect(response.status).toBe(413);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it("bounds account profile PATCH and forwards session proof on valid input", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", fetcher);
  const { PATCH } = await import("./[...path]/route");
  const context = { params: Promise.resolve({ path: ["auth", "account"] }) };
  const send = (body: string) => PATCH(new NextRequest("http://localhost:3000/api/v1/auth/account", {
    method: "PATCH", headers: { host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json",
      cookie: "ws_access=synthetic", "x-csrf-token": "synthetic-proof" }, body,
  }), context);
  expect((await send(" ".repeat(4097))).status).toBe(413);
  expect(fetcher).not.toHaveBeenCalled();
  expect((await send(JSON.stringify({ displayName: "Fixture" }))).status).toBe(200);
  const headers = fetcher.mock.calls[0][1].headers as Headers;
  expect(headers.get("x-csrf-token")).toBe("synthetic-proof");
  expect(headers.get("cookie")).toBe("ws_access=synthetic");
});

it("forwards an SSE body, headers and client cancellation without an ordinary timeout", async () => {
  const controller = new AbortController();
  const upstream = new ReadableStream<Uint8Array>({ start(stream) {
    stream.enqueue(new TextEncoder().encode(": connected\n\n"));
  } });
  const fetcher = vi.fn().mockResolvedValue(new Response(upstream, { headers: {
    "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no",
  } }));
  vi.stubGlobal("fetch", fetcher);
  const { GET } = await import("./[...path]/route");
  const req = new NextRequest("http://localhost:3000/api/v1/organizations/org/events", {
    headers: { cookie: "ws_access=synthetic" }, signal: controller.signal,
  });
  const response = await GET(req, { params: Promise.resolve({ path: ["organizations", "org", "events"] }) });
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  expect(response.headers.get("x-accel-buffering")).toBe("no");
  expect((await response.body!.getReader().read()).value).toEqual(new TextEncoder().encode(": connected\n\n"));
  expect(fetcher.mock.calls[0][1].headers.get("cookie")).toBe("ws_access=synthetic");
  controller.abort();
  expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
});

it("streams bounded attachment bytes and forwards only the attachment metadata headers", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ attachment: { id: "file-1" } }), {
    status: 201, headers: { "Content-Type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetcher);
  const { POST } = await import("./[...path]/route");
  const payload = new Uint8Array([0, 1, 255, 10]);
  const request = new NextRequest("http://localhost:3000/api/v1/organizations/org/projects/project/tasks/task/attachments", {
    method: "POST", headers: { host: "localhost:3000", origin: "http://localhost:3000", cookie: "ws_access=synthetic",
      "x-csrf-token": "proof", "content-type": "application/octet-stream", "x-attachment-filename": "report.csv",
      "x-attachment-media-type": "text/csv" }, body: payload,
  });
  const response = await POST(request, { params: Promise.resolve({ path: ["organizations", "org", "projects", "project", "tasks", "task", "attachments"] }) });
  expect(response.status).toBe(201);
  const init = fetcher.mock.calls[0][1] as RequestInit & { duplex?: string };
  expect(init.duplex).toBe("half");
  expect(init.headers).toMatchObject({});
  const forwardedHeaders = init.headers as Headers;
  expect(forwardedHeaders.get("x-attachment-filename")).toBe("report.csv");
  expect(forwardedHeaders.get("x-attachment-media-type")).toBe("text/csv");
  expect(forwardedHeaders.get("cookie")).toBe("ws_access=synthetic");
  expect([...new Uint8Array(await new Response(init.body).arrayBuffer())]).toEqual([...payload]);
});

it("rejects declared oversized attachment uploads before contacting the API", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const { POST } = await import("./[...path]/route");
  const request = new NextRequest("http://localhost:3000/api/v1/organizations/org/projects/project/tasks/task/attachments", {
    method: "POST", headers: { host: "localhost:3000", origin: "http://localhost:3000", "content-length": "10485761",
      "content-type": "application/octet-stream" }, body: new Uint8Array([1]),
  });
  const response = await POST(request, { params: Promise.resolve({ path: ["organizations", "org", "projects", "project", "tasks", "task", "attachments"] }) });
  expect(response.status).toBe(413);
  expect(fetcher).not.toHaveBeenCalled();
});
