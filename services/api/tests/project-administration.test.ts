import express from "express";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { createProjectRoutes } from "../src/routes/projects.routes.js";
import { createProjectService } from "../src/projects/service.js";
import { signedUuidCursor } from "../src/projects/team-contract.js";

const org = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", user = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const secret = Buffer.alloc(32, 9).toString("base64url");
it("requires authentication and rejects invalid directory parameters without a read", async () => {
  const transaction = vi.fn();
  const app = express().use(createProjectRoutes({ $transaction: transaction } as never,
    { authenticate: async () => ({ identity: { id: user } }) } as never, { AUTH_JWT_SECRET: secret } as never));
  const path = `/organizations/${org}/projects/administration`;
  await request(app).get(path).expect(401);
  for (const query of ["limit=101", "cursor=bad", "archive=true", "limit=0"]) {
    const response = await request(app).get(path + "?" + query).set("Cookie", "ws_access=fixture").expect(400);
    expect(response.body.error.code).toBe("INVALID_QUERY");
    expect(response.headers["cache-control"]).toBe("no-store");
  }
  expect(transaction).not.toHaveBeenCalled();
});
it("domain separates administrative cursor scope", () => {
  const scope = ["project-administration:v1", user, org, "search", 25];
  const token = signedUuidCursor(secret, scope).encode(org);
  expect(signedUuidCursor(secret, scope).decode(token)).toBe(org);
  for (let i = 0; i < scope.length; i++) {
    const changed = [...scope]; changed[i] = "different";
    expect(signedUuidCursor(secret, changed).decode(token)).toBeUndefined();
  }
});
it("discards stale owner pages and propagates database failures", async () => {
  const findMany = vi.fn().mockRejectedValue(new Error("Synthetic unavailable"));
  const tx = { membership: { findFirst: async () => ({ id: org, role: "owner" }) }, project: { findMany } };
  const db = { membership: { findFirst: async () => ({ id: org, role: "manager" }) },
    $transaction: async (run: (tx: unknown) => unknown) => run(tx) };
  const service = createProjectService(db as never);
  await expect(service.administration(user, org, { limit: 25, search: "" })).rejects.toThrow("Synthetic unavailable");
  findMany.mockResolvedValue([{ id: org, title: "Synthetic", archivedAt: null, memberships: [] }]);
  await expect(service.administration(user, org, { limit: 25, search: "" })).rejects.toMatchObject({ status: 403 });
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 26, orderBy: { id: "asc" },
    where: expect.objectContaining({ organizationId: org }) }));
});
