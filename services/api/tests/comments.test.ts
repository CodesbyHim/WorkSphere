import { createHmac } from "node:crypto";
import express from "express";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { parseEnvironment } from "../src/config/env.js";
import { createWorkRoutes } from "../src/routes/work.routes.js";
import { requestId } from "../src/middleware/request-id.js";
import { commentCursor, createComment, moderateComment } from "../src/comments/contract.js";

const organizationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const projectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const taskId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const commentId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const scope = { organizationId, projectId, taskId };
const path = `/organizations/${organizationId}/projects/${projectId}/tasks/${taskId}/comments`;
const origin = "http://localhost:3000";
const secret = Buffer.alloc(32, 9).toString("base64url");

it("counts normalized Unicode code points and validates moderation reasons", () => {
  const text = "😀".repeat(4_997) + "e\u0301\nX";
  expect(createComment.parse({ body: " \r\n" + "😀".repeat(4_996) + "e\u0301\r\nX " }).body)
    .toBe(text.slice(2));
  for (const body of [text, "\r\n\u00a0\uFEFF", "nul\0", "invalid\uD800"]) {
    expect(createComment.safeParse({ body }).success).toBe(false);
  }
  expect(moderateComment.parse({ expectedVersion: 1, reason: "  a\rb " }).reason).toBe("a\nb");
  expect(moderateComment.safeParse({ expectedVersion: 1, reason: "a".repeat(501) }).success).toBe(false);
});

it("accepts supplementary Unicode and rejects only unpaired surrogates", () => {
  for (const value of ["plain text", "😀", "A😀e\u0301\r\nZ", "😀".repeat(5_000)]) {
    expect(createComment.safeParse({ body: value }).success).toBe(true);
  }
  for (const value of ["😀".repeat(5_001), "a\uD800", "a\uDC00"]) {
    expect(createComment.safeParse({ body: value }).success).toBe(false);
  }
  for (const reason of ["ordinary", "😀", "A😀e\u0301", "😀".repeat(500)]) {
    expect(moderateComment.safeParse({ expectedVersion: 1, reason }).success).toBe(true);
  }
  for (const reason of ["😀".repeat(501), "a\uD800", "a\uDC00"]) {
    expect(moderateComment.safeParse({ expectedVersion: 1, reason }).success).toBe(false);
  }
});

it("binds signed cursors to tenant, project, task, page size and signature", () => {
  const encoder = commentCursor(secret, scope, 50);
  const token = encoder.encode(commentId);
  expect(encoder.decode(token)).toBe(commentId);
  expect(encoder.decode(token.slice(0, 36) + "." + "x".repeat(43))).toBeUndefined();
  for (const key of ["organizationId", "projectId", "taskId"] as const) {
    expect(commentCursor(secret, { ...scope, [key]: commentId }, 50).decode(token)).toBeUndefined();
  }
  expect(commentCursor(secret, scope, 51).decode(token)).toBeUndefined();
});

it("requires trusted work-route CSRF and rejects invalid mutation fields before persistence", async () => {
  const config = parseEnvironment({ POSTGRES_PASSWORD: "fixture", REDIS_PASSWORD: "fixture", AUTH_JWT_SECRET: secret,
    AUTH_TRUSTED_ORIGIN: origin });
  if (!config.success) throw new Error("Invalid test configuration");
  const transact = vi.fn(), sessionId = "fixture-session";
  const sessions = { authenticate: async () => ({ identity: { id: commentId }, sessionId }) };
  const app = express().use(requestId, express.json(), createWorkRoutes({ $transaction: transact } as never,
    sessions as never, config.data));
  const proof = createHmac("sha256", Buffer.from(secret, "base64url")).update(`csrf:${sessionId}`).digest("base64url");
  await request(app).post(path).set("Cookie", "ws_access=fixture").send({ body: "text" }).expect(403);
  for (const [method, url, data] of [
    ["post", path, { body: "text", authorMemberId: commentId }],
    ["patch", `${path}/${commentId}`, { body: "text" }],
    ["delete", `${path}/${commentId}`, { expectedVersion: 1, reason: "ignored" }],
    ["post", `${path}/${commentId}/moderation`, { expectedVersion: 1, reason: " " }],
  ] as const) {
    const result = await request(app)[method](url)
      .set("Origin", origin).set("Cookie", [`ws_access=fixture`, `ws_csrf=${proof}`])
      .set("X-CSRF-Token", proof).send(data).expect(400);
    expect(result.body.error).toMatchObject({ code: "INVALID_BODY", requestId: expect.any(String) });
  }
  expect(transact).not.toHaveBeenCalled();
});
