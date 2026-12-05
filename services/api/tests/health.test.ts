import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";

const app = createApp();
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

    expect(response.body).toEqual({ status: "ready" });
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("reports unavailability while the process is not ready", async () => {
    const response = await request(createApp(() => false)).get("/ready").expect(503);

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
    const failingApp = createApp(() => {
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
    expect(parseEnvironment({ UNRELATED: "ignored" })).toEqual({
      success: true,
      data: { API_HOST: "127.0.0.1", API_PORT: 4000 },
    });
  });

  it("accepts an IPv6 address and parses the port as a number", () => {
    expect(parseEnvironment({ API_HOST: "::1", API_PORT: "65535" })).toEqual({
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
});
