// Reuses the pinned OpenAPI validator's standards-aware Draft 4 dependency.
const fs = require('node:fs');
const console = require('node:console');
const { createRequire } = require('node:module');
const parserRequire = createRequire(require.resolve('@apidevtools/swagger-parser'));
const Ajv = parserRequire('ajv-draft-04');
const schema = JSON.parse(fs.readFileSync('docs/api/postman-collection-v2.1.schema.json', 'utf8'));
const collection = JSON.parse(fs.readFileSync('docs/api/worksphere.postman_collection.json', 'utf8'));
const environment = JSON.parse(fs.readFileSync('docs/api/local.postman_environment.json', 'utf8'));
const validator = new Ajv({ strict: false, validateFormats: false, allErrors: true });
if (!validator.validate(schema, collection)) throw new Error(JSON.stringify(validator.errors));
const analyticsCollection = JSON.parse(fs.readFileSync('docs/api/worksphere-analytics.postman_collection.json', 'utf8'));
if (!validator.validate(schema, analyticsCollection)) throw new Error(JSON.stringify(validator.errors));
if (analyticsCollection.variable.find(v => v.key === 'internalBearer')?.value !== '') throw new Error('Embedded analytics credential');
if (!analyticsCollection.item.some(item => item.request?.url === '{{baseUrl}}/api/v1/project-metrics')) throw new Error('Missing analytics request');
for (const folder of collection.item) for (const item of folder.item) {
  if (!item.request.url.startsWith('{{baseUrl}}/')) throw new Error('Nonlocal request target');
  for (const header of item.request.header) if (/cookie|authorization/i.test(header.key)) throw new Error('Embedded credential header');
  if (item.request.body?.mode === 'raw' && /"(?:password|currentPassword|newPassword|token)"\s*:\s*"(?!\{\{)/.test(item.request.body.raw)) throw new Error('Embedded body credential');
}
for (const key of ['password', 'newPassword', 'email', 'csrfToken', 'invitationToken', 'svix-signature']) {
  if (collection.variable.find(v => v.key === key).value !== '') throw new Error('Embedded credential variable');
  if (environment.values.find(v => v.key === key).value !== '') throw new Error('Embedded environment credential');
}
if (/X-Amz-Signature=|ws_access=|ws_refresh=/.test(JSON.stringify([collection, environment]))) throw new Error('Embedded cookie or signed URL');
console.log('Official Postman v2.1 schema and credential/target checks: PASS');
