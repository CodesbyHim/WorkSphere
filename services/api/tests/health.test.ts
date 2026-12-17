import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";

const healthy = { postgres: async () => true, redis: async () => true, analytics: async () => true };
const credentials = { POSTGRES_PASSWORD: "synthetic-pg", REDIS_PASSWORD: "synthetic-redis",
  AUTH_JWT_SECRET: Buffer.alloc(32, 7).toString("base64url"), AUTH_TRUSTED_ORIGIN: "http://localhost:3000" };
const available = { postgres: "available", redis: "available", analytics: "available" };
const app = createApp(healthy);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe("API routes", () => {
  it("reports process liveness and generates a request ID", async () => {
    const response = await request(app).get("/health").expect(200);

    expect(response.body).toEqual({ status: "ok" });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-request-id"]).toMatch(uuid);
    expect(response.headers["x-powered-by"]).toBeUndefined();
  });

  it("reports readiness for the current API process", async () => {
    const response = await request(app).get("/ready").expect(200);

    expect(response.body).toEqual({ status: "ready", dependencies: available });
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("reports unavailability while the process is not ready", async () => {
    const response = await request(createApp(healthy, () => false)).get("/ready").expect(503);

    expect(response.body).toEqual({
      error: {
        code: "NOT_READY",
        message: "API is not ready.",
        requestId: response.headers["x-request-id"],
      },
    });
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("identifies the versioned API", async () => {
    const response = await request(app).get("/api/v1").expect(200);

    expect(response.body).toEqual({ name: "WorkSphere API", version: "v1" });
  });

  it.each(["postgres", "redis"])("reports a safe 503 when %s fails", async (name) => {
    const failure = async () => { throw new Error("synthetic private diagnostic"); };
    const response = await request(createApp({ ...healthy, [name]: failure }))
      .get("/ready").set("X-Request-Id", "outage-test").expect(503);
    expect(response.body).toEqual({
      dependencies: { ...available, [name]: "unavailable" },
      error: { code: "NOT_READY", message: "API is not ready.", requestId: "outage-test" },
    });
  });

  it("bounds a stalled dependency check", async () => {
    const stalled = () => new Promise<boolean>(() => {});
    const response = await request(createApp({ ...healthy, redis: stalled }))
      .get("/ready").timeout(3500).expect(503);
    expect(response.body.dependencies).toEqual({ ...available, redis: "unavailable" });
  });

  it("keeps the core ready when analytics fails and forwards the request ID", async () => {
    const analytics = vi.fn().mockRejectedValue(new Error("synthetic upstream exception"));
    const response = await request(createApp({ ...healthy, analytics }))
      .get("/ready").set("X-Request-Id", "analytics-check").expect(200);
    expect(analytics).toHaveBeenCalledWith("analytics-check");
    expect(response.body).toEqual({ status: "ready", dependencies: { ...available, analytics: "unavailable" } });
  });

  it("answers liveness without touching any dependency during an outage", async () => {
    const offline = vi.fn().mockResolvedValue(false);
    await request(createApp({ postgres: offline, redis: offline, analytics: offline }))
      .get("/health").expect(200, { status: "ok" });
    expect(offline).not.toHaveBeenCalled();
  });

  it("returns a JSON 404 with the incoming request ID", async () => {
    const response = await request(app)
      .get("/missing")
      .set("X-Request-Id", "upstream-01")
      .expect(404)
      .expect("X-Request-Id", "upstream-01");

    expect(response.body).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "Route not found.",
        requestId: "upstream-01",
      },
    });
  });

  it("records bounded structured request metrics without request payloads", async () => {
    const writes: string[] = [];
    const original = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; }) as typeof process.stdout.write;
    try {
      await request(app).post("/api/v1").set("X-Request-Id", "metric-check")
        .set("Content-Type", "application/json").send({ password: "synthetic-secret" }).expect(404);
    } finally { process.stdout.write = original; }
    const entries = writes.map(line => JSON.parse(line) as Record<string, unknown>);
    const event = entries.find(entry => entry.event === "http.request");
    expect(event).toMatchObject({ severity: "warn", service: "api", component: "http", requestId: "metric-check",
      status: 404, outcome: "failure", metric: "http_requests_total", metricValue: 1, failureMetricValue: 1 });
    expect(event?.timestamp).toEqual(expect.any(String));
    expect(event?.durationMs).toEqual(expect.any(Number));
    expect(writes.join(" ")).not.toContain("synthetic-secret");
  });

  it.each(["invalid id", "a".repeat(65)])("replaces an invalid request ID", async (id) => {
    const response = await request(app).get("/health").set("X-Request-Id", id).expect(200);

    expect(response.headers["x-request-id"]).toMatch(uuid);
  });
});

describe("safe errors", () => {
  it("returns a JSON 400 without echoing a malformed payload", async () => {
    const response = await request(app)
      .post("/api/v1")
      .set("Content-Type", "application/json")
      .set("X-Request-Id", "bad-json")
      .send('{"example":"synthetic-private-value"')
      .expect(400)
      .expect("X-Request-Id", "bad-json");

    expect(response.body).toEqual({
      error: {
        code: "INVALID_JSON",
        message: "Request body must contain valid JSON.",
        requestId: "bad-json",
      },
    });
  });

  it("returns 413 for JSON above the configured limit", async () => {
    const response = await request(app)
      .post("/api/v1")
      .send({ example: "x".repeat(100 * 1024) })
      .expect(413);

    expect(response.body).toEqual({
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "Request body exceeds the 100 KB limit.",
        requestId: response.headers["x-request-id"],
      },
    });
  });

  it("returns 415 for an unsupported JSON charset", async () => {
    const response = await request(app)
      .post("/api/v1")
      .set("Content-Type", "application/json; charset=iso-8859-1")
      .send("{}")
      .expect(415);

    expect(response.body.error.code).toBe("UNSUPPORTED_BODY");
  });

  it("returns a generic 500 without the thrown message or stack", async () => {
    const failingApp = createApp(healthy, () => {
      throw new Error("synthetic private diagnostic");
    });
    const response = await request(failingApp).get("/ready").expect(500);

    expect(response.body).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        message: "An unexpected error occurred.",
        requestId: response.headers["x-request-id"],
      },
    });
  });
});

describe("API environment", () => {
  it("defaults to loopback on port 4000", () => {
    expect(parseEnvironment({ ...credentials, UNRELATED: "ignored" })).toEqual({
      success: true,
      data: {
        API_DOCS_ENABLED: "false",
        API_HOST: "127.0.0.1", API_PORT: 4000, POSTGRES_HOST: "127.0.0.1", POSTGRES_PORT: 5432,
        POSTGRES_DB: "worksphere_dev", POSTGRES_USER: "worksphere_dev", REDIS_HOST: "127.0.0.1",
        REDIS_PORT: 6379, ANALYTICS_BASE_URL: "http://127.0.0.1:8000", NODE_ENV: "development",
        AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING: "false", ...credentials,
        SSE_MAX_CONNECTIONS: 100, SSE_MAX_CONNECTIONS_PER_USER: 5,
        SSE_HEARTBEAT_MS: 25_000, SSE_REVALIDATE_MS: 60_000,
      },
    });
  });

  it("accepts an IPv6 address and parses the port as a number", () => {
    expect(parseEnvironment({ ...credentials, API_HOST: "::1", API_PORT: "65535" })).toMatchObject({
      success: true,
      data: { API_HOST: "::1", API_PORT: 65535 },
    });
  });

  it.each(["", "0", "65536", "4000.5", "4e3", "abc"])("rejects the invalid port %j", (port) => {
    const result = parseEnvironment({ API_PORT: port });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0]?.path).toEqual(["API_PORT"]);
  });

  it("rejects a host value that is not an IP address", () => {
    const result = parseEnvironment({ API_HOST: "invalid-host" });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0]?.path).toEqual(["API_HOST"]);
  });

  it("accepts Docker service names and alternate ports", () => {
    expect(parseEnvironment({ ...credentials, POSTGRES_HOST: "postgres", REDIS_HOST: "redis",
      POSTGRES_PORT: "15432", REDIS_PORT: "16379", ANALYTICS_BASE_URL: "http://analytics:8000" }))
      .toMatchObject({ success: true, data: { POSTGRES_PORT: 15432, REDIS_PORT: 16379 } });
  });

  it.each([
    ["POSTGRES_HOST", "bad host"], ["REDIS_HOST", "http://redis"], ["POSTGRES_PORT", "0"],
    ["REDIS_PORT", "65536"], ["POSTGRES_DB", " "], ["POSTGRES_USER", ""],
    ["POSTGRES_PASSWORD", ""], ["REDIS_PASSWORD", ""], ["ANALYTICS_BASE_URL", "bad-url"],
    ["ANALYTICS_BASE_URL", "file:///tmp"], ["ANALYTICS_BASE_URL", "https://test:example@localhost"],
    ["ANALYTICS_BASE_URL", "http://localhost/private?query=true"],
  ])("rejects invalid %s settings", (field, value) => {
    const result = parseEnvironment({ ...credentials, [field]: value });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0].path).toEqual([field]);
  });

  it("requires a dedicated JWT secret and trusted browser origin", () => {
    for (const input of [
      { ...credentials, AUTH_JWT_SECRET: "short" },
      { ...credentials, AUTH_TRUSTED_ORIGIN: "https://evil.example/path" },
      { ...credentials, AUTH_JWT_SECRET: undefined },
    ]) {
      expect(parseEnvironment(input).success).toBe(false);
    }
  });
});
