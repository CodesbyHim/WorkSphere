// Disposable local fault drills. No .env files or hosted providers are used.
// Run from the repository root: node --import tsx tests/operations/run-local-drills.mjs
import assert from "node:assert/strict";
import { randomBytes, createHmac } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createServer, createConnection } from "node:net";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Pool } from "pg";
import { createDependencies } from "../../services/api/src/dependencies/index.ts";
import { createPostgresPool } from "../../services/api/src/dependencies/postgres.ts";
import { parseEnvironment } from "../../services/api/src/config/env.ts";
import { parseIntegrationEnvironment } from "../../services/api/src/config/integrations.ts";
import { createSessionService } from "../../services/api/src/identity/sessions.ts";
import { hashPassword } from "../../services/api/src/identity/password.ts";
import { createOrganizationService } from "../../services/api/src/organizations/service.ts";
import { createProjectService } from "../../services/api/src/projects/service.ts";
import { createWorkService } from "../../services/api/src/work/service.ts";
import { createWorkflowService } from "../../services/api/src/workflows/service.ts";
import { createApp } from "../../services/api/src/app.ts";
import { dispatcherEnvironment, notificationWorkerEnvironment } from "../../services/api/src/outbox/config.ts";
import { createDispatcher } from "../../services/api/src/outbox/dispatcher.ts";
import { createOutboxRepository } from "../../services/api/src/outbox/repository.ts";
import { createOutboxQueue } from "../../services/api/src/outbox/queue.ts";
import { createNotificationRepository } from "../../services/api/src/outbox/notification-repository.ts";
import { createNotificationWorker } from "../../services/api/src/outbox/notification-worker.ts";
import { emailQueueName } from "../../services/api/src/outbox/contract.ts";

const root = resolve(import.meta.dirname, "../..");
const require = createRequire(import.meta.url);
const suffix = randomBytes(6).toString("hex");
const password = randomBytes(24).toString("hex");
const jwt = randomBytes(32).toString("base64url");
const containers = [], queues = [], sockets = new Set(), children = [];
const evidence = { revision: spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim(),
  node: process.version, startedAt: new Date().toISOString(), events: [] };
const output = resolve(root, "tmp/local-engineering/drills.json");
mkdirSync(resolve(root, "tmp/local-engineering"), { recursive: true });
let deps, admin, workerPool, notificationWorker, dispatcherRun, server, gateway, stop;
let smtpMode = "healthy", smtpConnections = 0, smtpRejected = 0;
const workerLogs = [];
function record(event, values = {}) {
  const entry = { at: new Date().toISOString(), event, ...values };
  evidence.events.push(entry); console.log(JSON.stringify(entry));
}
function docker(args, input) {
  const result = spawnSync("docker", args, { input, encoding: "utf8", timeout: 30_000 });
  if (result.status !== 0) throw new Error(`DOCKER_${args[0]}_FAILED`);
  return result.stdout.trim();
}
async function wait(label, condition, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await condition()) return; await sleep(100); }
  throw new Error(`WAIT_${label}_EXCEEDED`);
}
async function listen(server) {
  await new Promise((done, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", done); });
  return server.address().port;
}
function published(name, port) { return Number(docker(["port", name, `${port}/tcp`]).split(":").at(-1)); }
async function node(args, env, cwd = root) {
  await new Promise((done, fail) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.resume(); child.stderr.resume();
    child.on("error", fail); child.on("exit", code => code === 0 ? done() : fail(new Error("CHILD_COMMAND_FAILED")));
  });
}
function track(socket) { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); socket.on("error", () => {}); }
try {
  evidence.persistentBefore = {
    containers: docker(["ps", "-a", "--format", "{{.ID}}|{{.Names}}|{{.Status}}"]),
    volumes: docker(["volume", "ls", "-q"]),
  };
  const pg = `worksphere-drill-pg-${suffix}`, redis = `worksphere-drill-redis-${suffix}`, mail = `worksphere-drill-mail-${suffix}`;
  for (const [name, args] of [
    [pg, ["--tmpfs", "/var/lib/postgresql/data", "-p", "127.0.0.1::5432", "-e", `POSTGRES_PASSWORD=${password}`, "-e", "POSTGRES_DB=worksphere_test", "postgres:17.12-alpine"]],
    [redis, ["-p", "127.0.0.1::6379", "redis:7.4.12-alpine", "redis-server", "--requirepass", password, "--save", "", "--appendonly", "no"]],
    [mail, ["-p", "127.0.0.1::1025", "-p", "127.0.0.1::8025", "axllent/mailpit:v1.29.2", "--smtp-disable-rdns", "--disable-version-check"]],
  ]) {
    docker(["create", "--pull=never", "--name", name, "--label", `worksphere.local-drill=${suffix}`, ...args]);
    containers.push(name); docker(["start", name]);
  }
  const pgPort = published(pg, 5432), redisPort = published(redis, 6379), smtpPort = published(mail, 1025), mailPort = published(mail, 8025);
  gateway = createServer(socket => {
    track(socket); smtpConnections++;
    if (smtpMode === "unavailable") { smtpRejected++; socket.end("451 4.3.0 Temporary local provider outage\r\n"); return; }
    if (smtpMode === "disconnect") { socket.destroy(); return; }
    const upstream = createConnection({ host: "127.0.0.1", port: smtpPort }); track(upstream);
    socket.pipe(upstream).pipe(socket);
    socket.once("close", () => upstream.destroy()); upstream.once("close", () => socket.destroy());
  });
  const gatePort = await listen(gateway);
  // Explicit environment: do not inherit local provider or database configuration.
  const env = Object.fromEntries(["PATH", "Path", "SystemRoot", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "USERPROFILE"].filter(k => process.env[k]).map(k => [k, process.env[k]]));
  Object.assign(env, { NODE_ENV: "test", POSTGRES_HOST: "127.0.0.1", POSTGRES_PORT: String(pgPort), POSTGRES_DB: "worksphere_test",
    POSTGRES_USER: "worksphere_fixture_writer", POSTGRES_PASSWORD: password, REDIS_HOST: "127.0.0.1", REDIS_PORT: String(redisPort), REDIS_PASSWORD: password,
    AUTH_JWT_SECRET: jwt, AUTH_TRUSTED_ORIGIN: "http://127.0.0.1:3400", FRONTEND_ORIGIN: "http://127.0.0.1:3400",
    EMAIL_PROVIDER: "mailpit", EMAIL_FROM: "sender@example.test", MAILPIT_HOST: "127.0.0.1", MAILPIT_PORT: String(gatePort),
    INVITATION_VERIFICATION_MODE: "email", INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: "drill", INVITATION_TOKEN_ENCRYPTION_KEYS: JSON.stringify({ drill: randomBytes(32).toString("base64url") }),
    EMAIL_RETRY_MAX_ATTEMPTS: "2", EMAIL_API_TIMEOUT_MS: "1000", OUTBOX_MAX_ATTEMPTS: "20", OUTBOX_POLL_MS: "100", OUTBOX_RECONCILE_MS: "1000" });
  const migrationUrl = `postgresql://postgres:${password}@127.0.0.1:${pgPort}/worksphere_test`;
  admin = new Pool({ connectionString: migrationUrl, max: 3 });
  await wait("POSTGRES", async () => { try { await admin.query("SELECT 1"); return true; } catch { return false; } });
  await node([require.resolve("prisma/build/index.js"), "migrate", "deploy"], { ...env, MIGRATION_DATABASE_URL: migrationUrl }, resolve(root, "services/api"));
  docker(["exec", "-i", pg, "psql", "-U", "postgres", "-d", "worksphere_test", "-v", "ON_ERROR_STOP=1"],
    `${readFileSync(resolve(root, "services/api/tests/database-role.sql"), "utf8")}\nALTER ROLE worksphere_fixture_writer PASSWORD '${password}';`);
  const parsed = parseEnvironment(env), integrationParsed = parseIntegrationEnvironment(env);
  assert(parsed.success && integrationParsed.success, "CONFIGURATION_INVALID");
  const config = parsed.data, integration = integrationParsed.data;
  deps = createDependencies(config); await deps.ensureRedisReady();
  workerPool = createPostgresPool(config, 3);
  const db = deps.prisma, sessions = createSessionService(db, jwt);
  server = createApp({ ...deps.checks, analytics: async () => true }, () => true,
    { sessions, config, integrations: integration, prisma: db, pool: deps.pool, redis: deps.redis, ensureRedisReady: deps.ensureRedisReady }).listen(0, "127.0.0.1");
  await new Promise(done => server.listening ? done() : server.once("listening", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  const owner = await db.user.create({ data: { normalizedEmail: "owner@example.test", displayName: "Synthetic owner", passwordHash: await hashPassword("Local-drill-only-password-2030") } });
  const organizations = createOrganizationService(db, integration);
  const org = await organizations.create(owner.id, "Disposable drill organization", "local-drill");
  const recipientUser = await db.user.create({ data: { normalizedEmail: "member@example.test", displayName: "Synthetic member", passwordHash: "!" } });
  const recipient = await db.membership.create({ data: { organizationId: org.id, userId: recipientUser.id, role: "member" } });
  const projects = createProjectService(db), work = createWorkService(db);
  const project = await projects.createProject(owner.id, org.id, "DRILL", "Disposable project", "local-drill");
  await projects.grant(owner.id, org.id, project.id, recipient.id, "local-drill");
  await createWorkflowService(db).create(owner.id, org.id, project.id, "TODO", "IN_REVIEW", true, "local-drill");
  const loggedIn = await sessions.login(owner.normalizedEmail, "Local-drill-only-password-2030", "local-drill");
  const csrf = createHmac("sha256", Buffer.from(jwt, "base64url")).update(`csrf:${loggedIn.sessionId}`).digest("base64url");
  const cookie = `ws_access=${loggedIn.accessToken}; ws_csrf=${csrf}`;
  async function http(method, path, body) {
    const start = performance.now();
    const response = await fetch(base + path, { method, headers: { Cookie: cookie, Origin: config.AUTH_TRUSTED_ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000) });
    const payload = await response.json();
    assert(!JSON.stringify(payload).includes(password) && !JSON.stringify(payload).includes(jwt));
    return { status: response.status, ms: +(performance.now() - start).toFixed(2), payload };
  }
  const dispatchConfig = dispatcherEnvironment.parse(env);
  const notificationQueue = createOutboxQueue(dispatchConfig), emailQueue = createOutboxQueue(dispatchConfig, emailQueueName);
  queues.push(notificationQueue, emailQueue);
  const log = (code) => workerLogs.push(code);
  notificationWorker = createNotificationWorker(notificationWorkerEnvironment.parse(env), createNotificationRepository(workerPool), log);
  notificationWorker.on("failed", () => {});
  await notificationWorker.waitUntilReady(); void notificationWorker.run();
  stop = new AbortController();
  dispatcherRun = createDispatcher(dispatchConfig, createOutboxRepository(workerPool), notificationQueue, log, emailQueue).run(stop.signal);
  async function task() {
    return work.createTask(owner.id, org.id, project.id, { title: "Synthetic drill task", description: "", status: "TODO", priority: "MEDIUM", dueOn: null, milestoneId: null, assigneeId: recipient.id, parentId: null });
  }
  const taskPath = t => `/api/v1/organizations/${org.id}/projects/${project.id}/tasks/${t.id}`;
  async function eventFor(t) { return db.outboxEvent.findFirstOrThrow({ where: { activity: { taskId: t.id }, kind: "task.updated" } }); }
  async function notificationCount(event) { return db.notification.count({ where: { sourceEventId: event.id } }); }
  async function snapshot(t) { return { task: await db.task.findUniqueOrThrow({ where: { id: t.id }, select: { title: true, version: true, status: true } }), activity: await db.activity.count({ where: { taskId: t.id } }), outbox: await db.outboxEvent.count({ where: { activity: { taskId: t.id } } }) }; }
  const baselineTask = await task();
  const baselineRead = await http("GET", taskPath(baselineTask)); assert.equal(baselineRead.status, 200);
  const baselineWrite = await http("PATCH", taskPath(baselineTask), { expectedVersion: 1, status: "IN_REVIEW" }); assert.equal(baselineWrite.status, 200);
  const baselineEvent = await eventFor(baselineTask);
  await wait("BASELINE_NOTIFICATION", async () => await notificationCount(baselineEvent) === 1);
  record("database.baseline", { readMs: baselineRead.ms, writeMs: baselineWrite.ms, notificationCount: 1, sqlDeadlineMs: 750, poolMax: { api: 5, worker: 3 } });
  const contested = await task();
  // Hold this event in SQL until slow-insert triggers are active.
  await notificationWorker.pause();
  await work.updateTask(owner.id, org.id, project.id, contested.id, 1, { status: "IN_REVIEW" });
  const pendingEvent = await eventFor(contested), before = await snapshot(contested);
  await admin.query(`CREATE FUNCTION public.local_drill_delay() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1.2); RETURN NEW; END $$;
    CREATE TRIGGER local_drill_activity BEFORE INSERT ON activity FOR EACH ROW EXECUTE FUNCTION public.local_drill_delay();
    CREATE TRIGGER local_drill_notification BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION public.local_drill_delay()`);
  const faultStart = Date.now();
  notificationWorker.resume();
  const writes = [], reads = [], waitSamples = [];
  record("database.fault.started", { delayMs: 1200, durationMs: 25_000, method: "disposable PostgreSQL BEFORE INSERT pg_sleep on activity and notifications" });
  const observation = (async () => {
    while (Date.now() - faultStart < 25_000) {
      const rows = (await admin.query("SELECT wait_event_type,wait_event,count(*)::int AS sessions FROM pg_stat_activity WHERE datname=current_database() AND usename='worksphere_fixture_writer' AND state='active' GROUP BY 1,2")).rows;
      waitSamples.push(...rows);
      await sleep(150);
    }
  })();
  while (Date.now() - faultStart < 25_000) {
    const read = await http("GET", taskPath(contested)); assert.equal(read.status, 200); reads.push(read.ms);
    const failed = await http("PATCH", taskPath(contested), { expectedVersion: 2, title: "Interrupted draft" });
    assert.equal(failed.status, 500); assert.equal(failed.payload.error.code, "INTERNAL_ERROR");
    assert.equal(failed.payload.error.message, "An unexpected error occurred."); assert(failed.payload.error.requestId);
    writes.push(failed.ms);
    assert.deepEqual(await snapshot(contested), before, "PARTIAL_TASK_EFFECT");
    assert.equal(await notificationCount(pendingEvent), 0, "PARTIAL_NOTIFICATION_EFFECT");
    await sleep(100);
  }
  await observation;
  assert(writes.length >= 10); assert(waitSamples.some(r => r.wait_event === "PgSleep"));
  const workerFailures = workerLogs.filter(c => c === "NOTIFICATION_PROCESSING_FAILED").length; assert(workerFailures >= 2);
  const stats = docker(["stats", "--no-stream", "--format", "{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}", pg, redis]);
  await admin.query("DROP TRIGGER local_drill_activity ON activity; DROP TRIGGER local_drill_notification ON notifications; DROP FUNCTION public.local_drill_delay()");
  const durationMs = Date.now() - faultStart;
  record("database.fault.removed", { durationMs, failedWrites: writes.length, failedWriteMs: writes, successfulReadMs: reads, pgSleepSamples: waitSamples.filter(r => r.wait_event === "PgSleep").length, workerFailures, stats });
  const recovered = await http("PATCH", taskPath(contested), { expectedVersion: 2, title: "Recovered accepted draft" }); assert.equal(recovered.status, 200);
  await wait("RECOVERED_NOTIFICATION", async () => await notificationCount(pendingEvent) === 1, 45_000);
  const after = await snapshot(contested);
  assert.equal(after.task.version, 3); assert.equal(after.activity, before.activity + 1); assert.equal(after.outbox, before.outbox + 1);
  const stale = await http("PATCH", taskPath(contested), { expectedVersion: 2, title: "Stale draft" }); assert.equal(stale.status, 409);
  await notificationQueue.deliver({ organizationId: org.id, eventId: pendingEvent.id, version: 1 }, "completed");
  await sleep(1500); assert.equal(await notificationCount(pendingEvent), 1);
  assert.deepEqual(await snapshot(contested), after);
  record("database.recovered", { writeMs: recovered.ms, taskVersion: 3, activityCount: after.activity, outboxCount: after.outbox, notificationCountAfterRedelivery: 1, staleStatus: stale.status });

  const child = spawn(process.execPath, ["--import", "tsx", "services/api/src/email-worker.ts"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] }); children.push(child);
  let childOutput = "";
  child.stdout.on("data", data => { childOutput += data.toString(); }); child.stderr.on("data", data => { childOutput += data.toString(); });
  await wait("EMAIL_WORKER", () => childOutput.includes("worker.started"));
  async function issue(name) {
    const result = await http("POST", `/api/v1/organizations/${org.id}/invitations`, { email: `${name}@example.test`, role: "member" });
    assert.equal(result.status, 201); assert(!JSON.stringify(result.payload).includes("token"));
    const invitation = await db.invitation.findFirstOrThrow({ where: { organizationId: org.id, normalizedEmail: `${name}@example.test` } });
    const delivery = await db.emailDelivery.findFirstOrThrow({ where: { invitationId: invitation.id } });
    const event = await db.outboxEvent.findFirstOrThrow({ where: { emailDeliveryId: delivery.id } });
    return { invitation, delivery, event };
  }
  const current = offer => db.emailDelivery.findUniqueOrThrow({ where: { id: offer.delivery.id } });
  async function captures(name) {
    const response = await fetch(`http://127.0.0.1:${mailPort}/api/v1/messages`, { signal: AbortSignal.timeout(1000) });
    const body = await response.json(); return body.messages.filter(m => m.To.some(to => to.Address === `${name}@example.test`)).length;
  }
  async function submitted(offer) {
    await wait("EMAIL_SUBMITTED", async () => (await current(offer)).state === "submitted", 45_000);
    assert.equal(await db.invitationDeliverySecret.count({ where: { deliveryId: offer.delivery.id } }), 0);
    assert.equal((await db.outboxEvent.findUniqueOrThrow({ where: { id: offer.event.id } })).state, "completed");
  }
  const healthy = await issue("baseline"); await submitted(healthy); assert.equal(await captures("baseline"), 1);
  record("email.baseline", { state: "submitted", attempts: (await current(healthy)).attempts, capturedMessages: 1 });
  smtpMode = "unavailable"; record("email.outage.started", { response: "451 4.3.0", maximumDeliveryAttempts: 2, firstBackoffMs: 30_000 });
  const recover = await issue("recover");
  await wait("EMAIL_PENDING", async () => (await current(recover)).attempts === 1 && (await current(recover)).state === "pending");
  const retry = await current(recover);
  assert.equal(retry.errorCode, "provider_unavailable"); assert.equal(await captures("recover"), 0);
  assert.equal(await db.invitationDeliverySecret.count({ where: { deliveryId: retry.id } }), 1);
  const persistedEvent = await db.outboxEvent.findUniqueOrThrow({ where: { id: recover.event.id } });
  assert(["pending", "dispatched"].includes(persistedEvent.state));
  const backoffMs = retry.nextAttemptAt.getTime() - retry.updatedAt.getTime(); assert(backoffMs >= 29_900 && backoffMs <= 30_100);
  await sleep(5000); assert.equal((await current(recover)).attempts, 1);
  smtpMode = "healthy"; record("email.provider.restored", { durablePending: true, recordedBackoffMs: backoffMs, attemptsBeforeEligibility: 1 });
  await submitted(recover); assert.equal((await current(recover)).attempts, 2); assert.equal(await captures("recover"), 1);
  await emailQueue.deliver({ organizationId: org.id, eventId: recover.event.id, version: 1 }, "completed");
  await sleep(1500); assert.equal((await current(recover)).attempts, 2); assert.equal(await captures("recover"), 1);
  record("email.recovered", { attempts: 2, capturedMessagesAfterRedelivery: 1, secretRemoved: true });
  smtpMode = "unavailable"; const exhausted = await issue("exhausted");
  await wait("EMAIL_EXHAUSTED", async () => (await current(exhausted)).state === "failed", 45_000);
  const terminal = await current(exhausted); assert.equal(terminal.attempts, 2); assert.equal(terminal.errorCode, "retry_exhausted");
  assert.equal(await captures("exhausted"), 0);
  assert.equal(await db.invitationDeliverySecret.count({ where: { deliveryId: terminal.id } }), 0);
  smtpMode = "healthy";
  await emailQueue.deliver({ organizationId: org.id, eventId: exhausted.event.id, version: 1 }, "completed");
  await sleep(1500); assert.equal((await current(exhausted)).attempts, 2); assert.equal(await captures("exhausted"), 0);
  record("email.exhausted", { state: terminal.state, errorCode: terminal.errorCode, attempts: terminal.attempts, redeliveryResent: false });
  smtpMode = "disconnect"; const unknown = await issue("ambiguous");
  await wait("EMAIL_UNKNOWN", async () => (await current(unknown)).state === "unknown");
  assert.equal((await current(unknown)).errorCode, "provider_outcome_unknown"); smtpMode = "healthy";
  await emailQueue.deliver({ organizationId: org.id, eventId: unknown.event.id, version: 1 }, "completed");
  await sleep(1500); assert.equal((await current(unknown)).attempts, 1); assert.equal(await captures("ambiguous"), 0);
  const finalHealthy = await issue("final"); await submitted(finalHealthy); assert.equal(await captures("final"), 1);
  const invariant = (await admin.query(`SELECT
    (SELECT count(*)::int FROM (SELECT invitation_id FROM email_deliveries GROUP BY invitation_id HAVING count(*)>1) d) AS duplicate_deliveries,
    (SELECT count(*)::int FROM (SELECT source_event_id,recipient_id FROM notifications GROUP BY 1,2 HAVING count(*)>1) n) AS duplicate_notifications,
    (SELECT count(*)::int FROM email_deliveries WHERE state='sending') AS sending,
    (SELECT count(*)::int FROM invitations) AS invitations,
    (SELECT count(*)::int FROM email_deliveries) AS deliveries,
    (SELECT count(*)::int FROM invitation_delivery_secrets) AS retained_secrets`)).rows[0];
  assert.equal(invariant.duplicate_deliveries, 0); assert.equal(invariant.duplicate_notifications, 0); assert.equal(invariant.sending, 0);
  assert.equal(invariant.invitations, 5); assert.equal(invariant.deliveries, 5); assert.equal(invariant.retained_secrets, 1);
  // Inspect logs without writing recipient content, encrypted material or tokens to evidence.
  assert(!childOutput.includes(password) && !childOutput.includes(jwt) && !childOutput.includes("@example.test") && !childOutput.includes("invitations/accept"));
  record("email.final", { smtpConnections, smtpRejected, unknownAttempts: 1, unknownAutomaticallyRetried: false, finalHealthyCaptured: 1, invariant, workerLogsSanitized: true });
  evidence.result = "passed";
} catch (error) {
  evidence.result = "failed";
  // Assertions reference synthetic counts/statuses only; provider content is never logged.
  record("drill.failed", { message: error.message.replaceAll(password, "[redacted]").replaceAll(jwt, "[redacted]"), stackLocation: error.stack?.split("\n")[1] });
  process.exitCode = 1;
} finally {
  stop?.abort(); await dispatcherRun?.catch(() => {});
  for (const child of children) { const exited = new Promise(done => child.once("exit", done)); if (child.exitCode === null) { child.kill(); await exited; } }
  await notificationWorker?.close().catch(() => {});
  await Promise.allSettled(queues.map(queue => queue.close()));
  for (const socket of sockets) socket.destroy();
  if (gateway) await new Promise(done => gateway.close(done));
  if (server) await new Promise(done => { server.close(done); server.closeAllConnections(); });
  await deps?.close().catch(() => {}); await workerPool?.end().catch(() => {}); await admin?.end().catch(() => {});
  const cleanupErrors = [];
  for (const name of containers.reverse()) { try { docker(["rm", "-f", "-v", name]); } catch { cleanupErrors.push(name); } }
  evidence.cleanup = { errors: cleanupErrors, ownedRemaining: docker(["ps", "-a", "--filter", `label=worksphere.local-drill=${suffix}`, "--format", "{{.Names}}"]),
    volumesAfter: docker(["volume", "ls", "-q"]), persistentAfter: docker(["ps", "-a", "--format", "{{.ID}}|{{.Names}}|{{.Status}}"]), finishedAt: new Date().toISOString() };
  if (cleanupErrors.length || evidence.cleanup.ownedRemaining) process.exitCode = 1;
  writeFileSync(output, JSON.stringify(evidence, null, 2) + "\n");
  console.log(JSON.stringify({ event: "drill.finished", result: evidence.result, cleanupErrors: cleanupErrors.length, ownedRemaining: evidence.cleanup.ownedRemaining }));
}
