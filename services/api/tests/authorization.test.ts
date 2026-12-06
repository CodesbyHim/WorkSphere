import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { createOrganizationAuthorization } from "../src/authorization/organization.js";
import { hasOrganizationPermission } from "../src/authorization/policy.js";
import { requireAuthentication, requireOrganizationPermission } from "../src/middleware/authorization.js";
import { requestId } from "../src/middleware/request-id.js";
import { errorHandler } from "../src/middleware/error-handler.js";
import type { PrismaClient } from "../src/generated/prisma/client.js";
import type { createSessionService } from "../src/identity/sessions.js";

it("denies unknown roles and keeps nonowner organization permissions limited", () => {
  for (const role of ["manager", "member", "auditor"]) {
    expect(hasOrganizationPermission(role, "membership.read.self")).toBe(true);
    expect(hasOrganizationPermission(role, "roles.manage")).toBe(false);
    expect(hasOrganizationPermission(role, "audit.read.organization")).toBe(false);
  }
  expect(hasOrganizationPermission("platform_admin", "organization.manage")).toBe(false);
  expect(hasOrganizationPermission("owner", "project_grants.manage")).toBe(true);
});

it("uses consistent HTTP errors and ignores a forged client role", async () => {
  const userId = randomUUID();
  const organizationId = randomUUID();
  const membership = { id: randomUUID(), role: "manager" };
  const findFirst = vi.fn().mockResolvedValue(membership);
  const authorization = createOrganizationAuthorization({ membership: { findFirst } } as unknown as PrismaClient);
  const sessions = { authenticate: vi.fn().mockResolvedValue({ identity: { id: userId, platformAdmin: true }, sessionId: randomUUID() }) };
  const app = express();
  app.use(requestId);
  app.get("/orgs/:organizationId", requireAuthentication(sessions as unknown as ReturnType<typeof createSessionService>),
    requireOrganizationPermission(authorization, "roles.manage"), (_req, res) => res.json(res.locals.organization));
  app.use(errorHandler);
  const path = `/orgs/${organizationId}`;
  const missing = await request(app).get(path).expect(401);
  expect(missing.body.error).toMatchObject({ code: "AUTHENTICATION_FAILED", requestId: expect.any(String) });
  const denied = await request(app).get(path).set("Cookie", "ws_access=fixture").set("X-Role", "owner").expect(403);
  expect(denied.body.error.code).toBe("FORBIDDEN");
  expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId, organizationId,
    removedAt: null, organization: { archivedAt: null }, user: { disabledAt: null } }) }));
  findFirst.mockResolvedValueOnce(null);
  const hidden = await request(app).get(path).set("Cookie", "ws_access=fixture").expect(404);
  expect(hidden.body.error.code).toBe("NOT_FOUND");
  await request(app).get("/orgs/invalid").set("Cookie", "ws_access=fixture").expect(404);
  membership.role = "owner";
  const allowed = await request(app).get(path).set("Cookie", "ws_access=fixture").expect(200);
  expect(allowed.body).toMatchObject({ userId, organizationId, role: "owner" });
  findFirst.mockRejectedValueOnce(new Error("private database diagnostic"));
  const failed = await request(app).get(path).set("Cookie", "ws_access=fixture").expect(500);
  expect(failed.body.error.code).toBe("INTERNAL_ERROR");
  expect(JSON.stringify(failed.body)).not.toContain("private database diagnostic");
});
