import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Parser from '@apidevtools/swagger-parser';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { expect, it } from 'vitest';
import { createRoutes } from '../src/routes/index.js';
import { createAttachmentRoutes } from '../src/routes/attachments.routes.js';
import { createResendWebhookRoutes } from '../src/routes/resend-webhook.routes.js';
import type { AuthDependencies } from '../src/routes/auth.routes.js';

const document = JSON.parse(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'));
it('validates Postman against the vendored official v2.1 schema and checks credential variables', () => {
  execFileSync(process.execPath, ['services/api/scripts/verify-postman.cjs'], { cwd: fileURLToPath(new URL('../../../', import.meta.url)) });
});
it('serves local Swagger assets and the identical contract only with explicit opt-in, including production', async () => {
  for (const NODE_ENV of ['development', 'production']) for (const API_DOCS_ENABLED of ['false', 'true']) {
    const app = createApp({} as never, () => true, { sessions: {}, config: { NODE_ENV, API_DOCS_ENABLED } } as unknown as AuthDependencies);
    const enabled = API_DOCS_ENABLED === 'true';
    const response = await request(app).get('/openapi.json').expect(enabled ? 200 : 404);
    if (enabled) {
      expect(response.body).toEqual(document);
      const ui = await request(app).get('/docs').expect(200);
      expect(ui.headers['content-security-policy']).toContain("script-src 'self'");
      expect(ui.text).not.toContain('https://');
      await request(app).get('/docs/assets/swagger-ui-bundle.js').expect(200);
      const init = await request(app).get('/docs/init.js').expect(200);
      expect(init.text).toContain('supportedSubmitMethods:[]');
    } else await request(app).get('/docs').expect(404);
  }
});
it('keeps Postman identifiers and credentials as variables with cookie-derived CSRF', () => {
  const collection = JSON.parse(readFileSync(new URL('../../../docs/api/worksphere.postman_collection.json', import.meta.url), 'utf8'));
  expect(collection.info.schema).toBe('https://schema.getpostman.com/json/collection/v2.1.0/collection.json');
  for (const key of ['password', 'newPassword', 'email', 'csrfToken']) expect(collection.variable.find((v: {key:string}) => v.key === key).value).toBe('');
  expect(collection.event[0].script.exec.join('\n')).toContain('pm.cookies.get("ws_csrf")');
  expect(collection.item.flatMap((folder: { item: unknown[] }) => folder.item)).toHaveLength(86);
  const serialized = JSON.stringify(collection);
  expect(serialized).not.toMatch(/Bearer |ws_access=|ws_refresh=|X-Amz-Signature=/);
});
type Layer = { route?: { path: string | string[]; methods: Record<string, boolean> }; handle: { stack?: Layer[] } };
function collect(stack: Layer[], prefix: string, nestedPrefixes: string[] = []): string[] {
  const result: string[] = [];
  for (const layer of stack) {
    if (layer.route) for (const path of [layer.route.path].flat()) for (const method of Object.keys(layer.route.methods)) {
      result.push(method.toUpperCase() + ' ' + (prefix + path).replace(/\/$/, '').replace(/:([A-Za-z]+)/g, '{$1}'));
    }
    else if (layer.handle.stack) result.push(...collect(layer.handle.stack, prefix + (nestedPrefixes.shift() ?? ''),
      ['/organizations/:organizationId/projects/:projectId/tasks/:taskId/comments']));
  }
  return result;
}
it('validates the authoritative OpenAPI 3.1 document with a standards-aware validator', async () => {
  await Parser.validate(structuredClone(document));
});
it('covers every registered business route, conditional integration and alias', () => {
  const auth = { prisma: {}, sessions: {}, config: { AUTH_JWT_SECRET: Buffer.alloc(32, 7).toString('base64url') },
    redis: {}, integrations: {}, ensureRedisReady: async () => {} } as unknown as AuthDependencies;
  const router = createRoutes({} as never, () => true, auth, { streams: {}, transport: {} } as never);
  const routes = collect(router.stack as unknown as Layer[], '', ['', '/api/v1/auth', '/api/v1/organizations',
    '/api/v1', '/api/v1', '/api/v1', '/api/v1', '/api/v1', '/api/v1']);
  const attachments = createAttachmentRoutes({} as never, {} as never, {} as never, auth.config, {} as never, {} as never);
  routes.push(...collect(attachments.stack as unknown as Layer[], '/api/v1'));
  const webhook = createResendWebhookRoutes({} as never, {} as never, async () => {}, 'whsec_' + Buffer.alloc(32, 7).toString('base64'));
  routes.push(...collect(webhook.stack as unknown as Layer[], '/api/v1/webhooks/resend'));
  const documented = Object.entries(document.paths).flatMap(([path, operations]) => Object.keys(operations as object).map(method => method.toUpperCase() + ' ' + path));
  expect(routes.sort()).toEqual(documented.sort());
  expect(routes).toHaveLength(83);
});
it('describes cookie security, CSRF, raw uploads and concurrency without bearer authentication', () => {
  expect(document.components.securitySchemes.accessCookie).toMatchObject({ type: 'apiKey', in: 'cookie', name: 'ws_access' });
  expect(document.components.securitySchemes.refreshCookie.name).toBe('ws_refresh');
  const task = document.paths['/api/v1/organizations/{organizationId}/projects/{projectId}/tasks/{taskId}'].patch;
  expect(task.security).toEqual([{ accessCookie: [], csrfHeader: [], csrfCookie: [] }]);
  expect(task.responses['409']).toBeDefined();
  expect(document.components.schemas.TaskUpdate.required).toContain('expectedVersion');
  expect(document.paths['/api/v1/auth/invitations/provision'].post.requestBody.content['application/json'].schema.required).toContain('displayName');
});
