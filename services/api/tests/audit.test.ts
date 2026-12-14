import express from "express";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { auditActions, auditCursor, auditPage } from "../src/audit/contract.js";
import { projectAuditEvent, type AuditRow } from "../src/audit/projection.js";
import { createAuditRoutes } from "../src/routes/audit.routes.js";
import { requestId } from "../src/middleware/request-id.js";
import { createAuditService } from "../src/audit/service.js";

const org = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", project = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const user = "cccccccc-cccc-4ccc-8ccc-cccccccccccc", member = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const secret = Buffer.alloc(32, 9).toString("base64url");
const scope = { organizationId: org, projectId: project }, query = { limit: 50 };

it("validates exact filters and strict bounded page queries", () => {
  expect(auditPage.parse({})).toEqual({ limit: 50 });
  expect(auditPage.parse({ limit: "100" }).limit).toBe(100);
  for (const input of [{ limit: "0" }, { limit: "101" }, { limit: "1.5" }, { limit: ["1", "2"] },
    { limit: "01" }, { action: "session.created" }, { action: "unknown" }, { actor: user }, { cursor: "" }]) {
    expect(auditPage.safeParse(input).success).toBe(false);
  }
});

it("binds timestamp cursors to every collection, viewer and query boundary", () => {
  const codec = auditCursor(secret, scope, user, member, query);
  const anchor = { occurredAt: "2026-12-14T00:00:00.000Z", id: org };
  const token = codec.encode(anchor);
  expect(codec.decode(token)).toEqual(anchor);
  expect(codec.decode(token.slice(0, -1) + (token.endsWith("x") ? "y" : "x"))).toBeUndefined();
  expect(codec.decode("invalid")).toBeUndefined();
  for (const args of [
    [{ organizationId: org }, user, member, query],
    [{ ...scope, organizationId: project }, user, member, query],
    [{ ...scope, projectId: org }, user, member, query],
    [scope, org, member, query], [scope, user, org, query],
    [scope, user, member, { limit: 100 }],
    [scope, user, member, { limit: 50, action: "project.created" }],
  ] as const) expect(auditCursor(secret, args[0], args[1], args[2], args[3]).decode(token)).toBeUndefined();
});

it("projects every supported action without arbitrary metadata or account/session data", () => {
  const row: AuditRow = { id: org, action: "", occurredAt: new Date(), subjectType: "", subjectKey: project,
    actorKind: "member", actorMemberId: member, displayName: null,
    detail: { passwordHash: "CANARY", body: "CANARY", moderationReason: "CANARY", sessionId: "CANARY",
      before: { title: "CANARY" }, after: { title: "CANARY" }, token: "CANARY", email: "CANARY",
      projectId: "CANARY", title: "CANARY", changes: { title: "CANARY" }, acceptedVersion: 2,
      changedFields: ["title", "dueOn", "CANARY"], from: "manager", to: "member" } };
  for (const [action, subjectType] of Object.entries(auditActions)) {
    const result = projectAuditEvent({ ...row, action, subjectType });
    expect(result.action).toBe(action);
    expect(JSON.stringify(result)).not.toContain("CANARY");
    expect(result.actor).toEqual({ kind: "member", memberId: member, displayName: "Unavailable actor" });
  }
  for (const action of ["unknown", "toString", "__proto__"]) {
    expect(projectAuditEvent({ ...row, action })).toMatchObject({ action: "unknown", actor: null, subject: null, details: {} });
  }
  expect(projectAuditEvent({ ...row, action: "project.created", subjectType: "session" }).subject).toBeNull();
});

it("rejects invalid API input before database access and requires authentication", async () => {
  const transaction = vi.fn();
  const sessions = { authenticate: async () => ({ identity: { id: user } }) };
  const app = express().use(requestId, createAuditRoutes({ $transaction: transaction } as never, sessions as never, secret));
  const path = `/organizations/${org}/audit-events`;
  const denied = await request(app).get(path).expect(401);
  expect(denied.headers["cache-control"]).toBe("no-store");
  for (const suffix of ["?limit=101", "?action=session.created", "?actor=x", "?cursor="]) {
    expect((await request(app).get(path + suffix).set("Cookie", "ws_access=fixture").expect(400)).body.error.code).toBe("INVALID_QUERY");
  }
  await request(app).get("/organizations/bad/audit-events").set("Cookie", "ws_access=fixture").expect(404);
  expect(transaction).not.toHaveBeenCalled();
});

it("propagates read failures and discards a page when final authorization fails", async () => {
  const membership = { findFirst: vi.fn().mockResolvedValue({ id: member, role: "owner" }) };
  const tx = { membership, $queryRaw: vi.fn().mockRejectedValue(new Error("Database unavailable")) };
  const db = { membership: { findFirst: vi.fn().mockResolvedValue(null) },
    $transaction: async (run: (client: unknown) => Promise<unknown>) => run(tx) };
  const service = createAuditService(db as never, secret);
  await expect(service.list(user, { organizationId: org }, query)).rejects.toThrow("Database unavailable");
  tx.$queryRaw.mockResolvedValue([]);
  await expect(service.list(user, { organizationId: org }, query)).rejects.toMatchObject({ status: 404 });
});
