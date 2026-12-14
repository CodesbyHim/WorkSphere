import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { createStreams } from "../src/realtime/streams.js";
import { invalidation } from "../src/realtime/transport.js";
import { parseEnvironment } from "../src/config/env.js";

const org = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const project = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const task = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const recipient = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const config = parseEnvironment({ POSTGRES_PASSWORD: "fixture", REDIS_PASSWORD: "fixture",
  AUTH_JWT_SECRET: Buffer.alloc(32).toString("base64url"), AUTH_TRUSTED_ORIGIN: "http://localhost:3000",
  SSE_MAX_CONNECTIONS: 1, SSE_MAX_CONNECTIONS_PER_USER: 1 });
const settings = (() => { if (!config.success) throw new Error("Invalid test configuration"); return config.data; })();

function harness() {
  let listener: ((value: unknown) => void) | undefined;
  let membership = true, grant = true, session = true, visibleTask = true;
  const prisma = { membership: { findFirst: vi.fn(async () => membership ? { id: recipient } : null) },
    project: { findFirst: vi.fn(async () => grant ? { id: project } : null) },
    task: { findFirst: vi.fn(async () => visibleTask ? { id: task } : null) } };
  const sessions = { authenticate: vi.fn(async () => { if (!session) throw Error("revoked"); return {}; }) };
  const transport = { subscribe: vi.fn((fn: (value: unknown) => void) => { listener = fn; return () => { listener = undefined; }; }) };
  const streams = createStreams(prisma as never, sessions as never, settings, transport as never);
  function response() {
    const emitter = new EventEmitter();
    const writes: string[] = [];
    const res = Object.assign(emitter, { locals: { auth: { identity: { id: "user" }, sessionId: "session" } },
      writableLength: 0, writes, statusCode: 200, ended: false,
      status(code: number) { this.statusCode = code; return this; },
      set() { return this; }, json() { return this; }, getHeader() { return "request"; },
      flushHeaders() {}, write(value: string) { writes.push(value); return true; },
      end() { this.ended = true; },
    });
    return res;
  }
  const req = { get: (name: string) => name === "cookie" ? "ws_access=fake" : undefined };
  return { streams, response, req, emit: (value: unknown) => listener?.(value),
    revokeMembership: () => { membership = false; }, revokeGrant: () => { grant = false; },
    revokeSession: () => { session = false; }, restoreSession: () => { session = true; },
    archiveTask: () => { visibleTask = false; } };
}
const pause = () => new Promise(resolve => setTimeout(resolve, 0));
it("limits connections, filters tenant and recipient, and cleans up on disconnect", async () => {
  const h = harness(), a = h.response(), second = h.response();
  h.streams.open(h.req as never, a as never, org);
  expect(a.writes).toEqual([": connected\n\n"]);
  h.streams.open(h.req as never, second as never, org);
  expect(second.statusCode).toBe(429);
  h.emit({ version: 1, type: "notifications.changed", organizationId: org, projectId: project,
    taskId: task, recipientId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" });
  h.emit({ version: 1, type: "tasks.changed", organizationId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    projectId: project, taskId: task });
  await pause(); expect(a.writes).toHaveLength(1);
  h.emit({ version: 1, type: "tasks.changed", organizationId: org, projectId: project, taskId: task });
  await pause(); expect(a.writes[1]).toContain("event: invalidate");
  a.emit("close"); expect(a.ended).toBe(true);
  h.streams.open(h.req as never, second as never, org);
  expect(second.writes).toHaveLength(1);
  h.streams.close(); expect(second.ended).toBe(true);
});

it("closes a stream on revoked session or membership and blocks revoked project events", async () => {
  const h = harness(), a = h.response(); h.streams.open(h.req as never, a as never, org);
  h.revokeGrant();
  h.emit({ version: 1, type: "tasks.changed", organizationId: org, projectId: project, taskId: task });
  await pause(); expect(a.ended).toBe(false); expect(a.writes).toHaveLength(1);
  h.emit({ version: 1, type: "teams.changed", organizationId: org });
  await pause(); expect(a.writes[1]).toContain('"teams.changed"');
  a.emit("close");
  const b = h.response(); h.streams.open(h.req as never, b as never, org);
  h.revokeSession();
  h.emit({ version: 1, type: "notifications.changed", organizationId: org, projectId: project,
    taskId: task, recipientId: recipient });
  await pause(); expect(b.ended).toBe(true);
  const c = h.response(); h.streams.open(h.req as never, c as never, org);
  h.restoreSession();
  h.revokeMembership();
  h.emit({ version: 1, type: "access.changed", organizationId: org });
  await pause(); expect(c.ended).toBe(true);
  const accessWrite = c.writes.find(write => write.includes("event: invalidate"));
  expect(accessWrite).toBeDefined();
  const accessPayload = JSON.parse(accessWrite!.split("data: ")[1].trim());
  expect(accessPayload).toEqual({ version: 1, type: "access.changed", organizationId: org });
  expect(accessPayload).not.toHaveProperty("projectId");
  expect(accessPayload).not.toHaveProperty("taskId");
  expect(accessPayload).not.toHaveProperty("recipientId");
  h.emit({ version: 1, type: "access.changed", organizationId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" });
  h.emit({ version: 1, type: "tasks.changed", organizationId: org, projectId: project, taskId: task });
  await pause();
  expect(c.writes.filter(write => write.includes("event: invalidate"))).toHaveLength(1);
});

it("rechecks a queued access change after an in-flight task hint", async () => {
  const h = harness(), response = h.response();
  h.streams.open(h.req as never, response as never, org);
  try {
    h.emit({ version: 1, type: "tasks.changed", organizationId: org, projectId: project, taskId: task });
    const changed = { version: 1, type: "access.changed", organizationId: org };
    h.emit(changed);
    h.emit(changed);
    await pause();
    expect(response.writes.slice(1)).toHaveLength(2);
    expect(response.writes[2]).toContain(JSON.stringify(changed));
    expect(response.ended).toBe(false);
  } finally { h.streams.close(); }
});

it("delivers a notification hint queued behind a comment hint", async () => {
  const h = harness(), response = h.response();
  h.streams.open(h.req as never, response as never, org);
  try {
    h.emit({ version: 1, type: "comments.changed", organizationId: org, projectId: project, taskId: task });
    const notification = { version: 1, type: "notifications.changed", organizationId: org,
      projectId: project, taskId: task, recipientId: recipient };
    h.emit(notification);
    await pause();
    expect(response.writes).toHaveLength(3);
    expect(response.writes[2]).toContain(JSON.stringify(notification));
  } finally { h.streams.close(); }
});

it("rejects malformed internal invalidations", () => {
  expect(invalidation.safeParse({ version: 1, type: "tasks.changed", organizationId: org,
    projectId: project, taskId: task, title: "private" }).success).toBe(false);
  expect(invalidation.safeParse({ version: 2, type: "tasks.changed", organizationId: org,
    projectId: project, taskId: task }).success).toBe(false);
});

it("disconnects a slow consumer and emits heartbeats for a healthy stream", () => {
  vi.useFakeTimers();
  try {
    const h = harness(), a = h.response(); h.streams.open(h.req as never, a as never, org);
    vi.advanceTimersByTime(settings.SSE_HEARTBEAT_MS);
    expect(a.writes).toContain(": heartbeat\n\n");
    a.writableLength = 20_000;
    vi.advanceTimersByTime(settings.SSE_HEARTBEAT_MS);
    expect(a.ended).toBe(true);
  } finally { vi.useRealTimers(); }
});

it("revalidates an idle stream and closes it after session revocation", async () => {
  vi.useFakeTimers();
  try {
    const h = harness(), a = h.response(); h.streams.open(h.req as never, a as never, org);
    h.revokeSession();
    await vi.advanceTimersByTimeAsync(settings.SSE_REVALIDATE_MS);
    expect(a.ended).toBe(true);
  } finally { vi.useRealTimers(); }
});

it("only sends milestone invalidations to current project readers", async () => {
  const h = harness(), response = h.response();
  h.streams.open(h.req as never, response as never, org);
  const hint = { version: 1, type: "milestones.changed", organizationId: org, projectId: project };
  expect(invalidation.safeParse(hint).success).toBe(true);
  expect(invalidation.safeParse({ ...hint, title: "Private title" }).success).toBe(false);
  h.emit(hint);
  await pause();
  expect(response.writes[1]).toContain('"milestones.changed"');
  h.revokeGrant();
  h.emit(hint);
  await pause();
  expect(response.writes).toHaveLength(2);
  h.streams.close();
});

it("sends identifier-only comment hints to current readers of a live task", async () => {
  const h = harness(), response = h.response();
  h.streams.open(h.req as never, response as never, org);
  const hint = { version: 1, type: "comments.changed", organizationId: org, projectId: project, taskId: task };
  try {
    expect(invalidation.parse(hint)).toEqual(hint);
    for (const field of ["body", "moderationReason", "commentId"]) {
      expect(invalidation.safeParse({ ...hint, [field]: "private" }).success).toBe(false);
    }
    h.emit(hint);
    await pause();
    expect(response.writes[1]).toContain(JSON.stringify(hint));
    h.archiveTask();
    h.emit(hint);
    await pause();
    h.revokeGrant();
    h.emit(hint);
    await pause();
    expect(response.writes).toHaveLength(2);
  } finally { h.streams.close(); }
});
