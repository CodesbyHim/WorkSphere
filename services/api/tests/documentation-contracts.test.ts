import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHmac } from 'node:crypto';
import { expect, it } from 'vitest';
import request from 'supertest';
import express from 'express';
import { Webhook } from 'svix';
import { createResendWebhookRoutes } from '../src/routes/resend-webhook.routes.js';
import { createAttachmentRoutes } from '../src/routes/attachments.routes.js';
import { requestId } from '../src/middleware/request-id.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { createApp } from '../src/app.js';
import { parseEnvironment } from '../src/config/env.js';
import type { AuthDependencies } from '../src/routes/auth.routes.js';

const require = createRequire(import.meta.url);
const parserRequire = createRequire(require.resolve('@apidevtools/swagger-parser'));
const Ajv = parserRequire('ajv/dist/2020');
const ajv = new Ajv({ strict: false, validateFormats: false, allErrors: true });
const document = JSON.parse(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'));
function validate(schema: object, value: unknown) {
  const check = ajv.compile({ ...schema, components: document.components });
  expect(check(value), JSON.stringify(check.errors)).toBe(true);
}
const org = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', project = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const path = `/api/v1/organizations/${org}/projects/${project}/tasks`;
const template = '/api/v1/organizations/{organizationId}/projects/{projectId}/tasks';
const secret = Buffer.alloc(32, 8).toString('base64url'), session = org, origin = 'http://localhost:3000';
const proof = createHmac('sha256', Buffer.from(secret, 'base64url')).update(`csrf:${session}`).digest('base64url');
function fixture(role = 'owner', version = 2, hiddenProject = false) {
  const config = parseEnvironment({ POSTGRES_PASSWORD: 'synthetic', REDIS_PASSWORD: 'synthetic', AUTH_JWT_SECRET: secret, AUTH_TRUSTED_ORIGIN: origin });
  if (!config.success) throw new Error('Invalid fixture');
  const identity = { id: org, normalizedEmail: 'synthetic@example.test', displayName: 'Synthetic', platformAdmin: false };
  const tx = { membership: { findFirst: async () => ({ id: org, role }) }, project: { findFirst: async (query: {where: {organizationId: string; id: string}}) => {
    expect(query.where).toMatchObject({ organizationId: org, id: project });
    return hiddenProject ? null : { id: project, organizationId: org };
  } },
    task: { findFirst: async () => ({ id: org, version, assigneeId: org }), findMany: async () => [] }, $queryRaw: async () => [{ id: org }] };
  const db = { ...tx, $transaction: async (fn: (value: typeof tx) => unknown) => fn(tx) };
  const auth = { config: config.data, prisma: db, sessions: { authenticate: async () => ({ identity, sessionId: session }), login: async () => ({ identity, sessionId: session, accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresAt: new Date(Date.now() + 60000) }) }, redis: { eval: async () => 1 }, ensureRedisReady: async () => {} } as unknown as AuthDependencies;
  return createApp({ postgres: async () => true, redis: async () => true, analytics: async () => true }, () => true, auth);
}
function responseSchema(path: string, method: string, status: number) {
  const response = document.paths[path][method].responses[String(status)];
  return response.$ref ? document.components.responses[response.$ref.split('/').pop()].content['application/json'].schema : response.content['application/json'].schema;
}
it('validates runtime login and safe unauthorized responses against documented schemas', async () => {
  const app = fixture();
  const login = await request(app).post('/api/v1/auth/login').set('Origin', origin).send({ email: 'synthetic@example.test', password: 'synthetic' }).expect(200);
  validate(responseSchema('/api/v1/auth/login', 'post', 200), login.body);
  expect([login.headers['set-cookie']].flat().join(';')).toContain('HttpOnly');
  const denied = await request(app).get('/api/v1/auth/me').expect(401);
  validate(responseSchema('/api/v1/auth/me', 'get', 401), denied.body);
  expect(denied.body.error.requestId).toBe(denied.headers['x-request-id']);
});
it('validates paginated results, invalid filters, stale task conflicts and auditor write denial', async () => {
  const app = fixture();
  const list = await request(app).get(path).set('Cookie', 'ws_access=synthetic').expect(200);
  validate(responseSchema(template, 'get', 200), list.body);
  const invalid = await request(app).get(path + '?limit=101').set('Cookie', 'ws_access=synthetic').expect(400);
  validate(responseSchema(template, 'get', 400), invalid.body);
  const hidden = await request(fixture('owner', 2, true)).get(path).set('Cookie', 'ws_access=synthetic').expect(404);
  validate(responseSchema(template, 'get', 404), hidden.body);
  for (const [role, status] of [['owner', 409], ['auditor', 403]] as const) {
    const result = await request(fixture(role)).patch(path + '/' + org).set('Cookie', [`ws_access=synthetic`, `ws_csrf=${proof}`]).set('Origin', origin).set('X-CSRF-Token', proof).send({ expectedVersion: 1, title: 'Losing draft' }).expect(status);
    validate(responseSchema(template + '/{taskId}', 'patch', status), result.body);
  }
});
it('validates every Postman JSON body with resolved synthetic variables against its OpenAPI request', () => {
  const collection = JSON.parse(readFileSync(new URL('../../../docs/api/worksphere.postman_collection.json', import.meta.url), 'utf8'));
  for (const folder of collection.item) for (const item of folder.item) {
    if (!item.request.body || item.request.body.mode !== 'raw') continue;
    const path = item.request.url.replace('{{baseUrl}}', '').replace(/\{\{([^}]+)\}\}/g, '{$1}');
    const schema = document.paths[path][item.request.method.toLowerCase()].requestBody?.content['application/json'].schema;
    if (!schema) continue;
    const raw = item.request.body.raw.replace(/\{\{([^}]+)\}\}/g, (_: string, key: string) => {
      if (['emailVerificationToken', 'registrationToken', 'passwordResetToken'].includes(key)) return 'A'.repeat(43);
      return key === 'expectedVersion' ? '1' : key === 'invitationToken' ? 'a'.repeat(43) : key.includes('Timestamp') || key === 'webhookCreatedAt' ? '2030-01-01T00:00:00.000Z' : /Id$/.test(key) ? org : key.toLowerCase().includes('email') ? 'synthetic@example.test' : 'Synthetic example password';
    });
    validate(schema, JSON.parse(raw));
  }
});
it('documents a concrete JSON success schema for every non-SSE operation with a body', () => {
  for (const [path, operations] of Object.entries(document.paths)) for (const operation of Object.values(operations as object) as { responses: Record<string, {content?: object}> }[]) {
    for (const [code, response] of Object.entries(operation.responses)) if (/^2/.test(code) && code !== '204' && !path.endsWith('/events')) expect(response.content).toHaveProperty('application/json');
  }
});
it('rejects tampered webhook signatures and acknowledges signed unsupported types without database access', async () => {
  const secret = 'whsec_' + Buffer.alloc(32, 251).toString('base64');
  const verifier = new Webhook(secret), timestamp = new Date();
  const raw = JSON.stringify({ type: 'synthetic.unsupported' });
  const signature = verifier.sign('synthetic-event', timestamp, raw);
  const app = express().use(requestId).use('/api/v1/webhooks/resend', express.raw({ type: 'application/json' }),
    createResendWebhookRoutes({} as never, { eval: async () => 1 } as never, async () => {}, secret)).use(errorHandler);
  const send = (payload: string) => request(app).post('/api/v1/webhooks/resend').set('Content-Type', 'application/json').set('svix-id', 'synthetic-event').set('svix-timestamp', String(Math.floor(timestamp.getTime() / 1000))).set('svix-signature', signature).send(payload);
  await send(raw).expect(204);
  const rejected = await send(raw + ' ').expect(401);
  validate(responseSchema('/api/v1/webhooks/resend', 'post', 401), rejected.body);
  expect(rejected.body.error.code).toBe('INVALID_SIGNATURE');
});
it('validates scoped attachment list/download responses and rejects nonbinary uploads before storage writes', async () => {
  const config = { AUTH_JWT_SECRET: secret, AUTH_TRUSTED_ORIGIN: origin };
  const row = { id: org, filename: 'sample.csv', detectedMediaType: 'text/csv', sizeBytes: 8, createdAt: new Date('2030-01-01T00:00:00.000Z'), objectKey: 'synthetic-key' };
  const tx = { membership: { findFirst: async () => ({ id: org, role: 'owner' }) }, project: { findFirst: async () => ({ id: project }) }, task: { findFirst: async () => ({ id: org }) }, taskAttachment: { findMany: async () => [row], findFirst: async () => row }, $queryRaw: async () => [{ id: org }] };
  const db = { ...tx, $transaction: async (fn: (value: typeof tx) => unknown) => fn(tx) };
  const app = express().use(requestId).use('/api/v1', createAttachmentRoutes(db as never, {} as never,
    { authenticate: async () => ({ identity: { id: org }, sessionId: session }) } as never, config as never, {} as never,
    { signGet: async () => 'https://storage.example.test/synthetic' } as never)).use(errorHandler);
  const endpoint = path + '/' + org + '/attachments', contract = template + '/{taskId}/attachments';
  const list = await request(app).get(endpoint).set('Cookie', 'ws_access=synthetic').expect(200);
  validate(responseSchema(contract, 'get', 200), list.body);
  const download = await request(app).get(endpoint + '/' + org + '/download').set('Cookie', 'ws_access=synthetic').expect(200);
  validate(responseSchema(contract + '/{attachmentId}/download', 'get', 200), download.body);
  const rejected = await request(app).post(endpoint).set('Cookie', [`ws_access=synthetic`, `ws_csrf=${proof}`]).set('Origin', origin).set('X-CSRF-Token', proof).send({}).expect(415);
  validate(responseSchema(contract, 'post', 415), rejected.body);
});
