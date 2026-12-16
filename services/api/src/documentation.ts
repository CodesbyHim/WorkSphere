import express from 'express';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const require = createRequire(import.meta.url);
const assets = dirname(require.resolve('swagger-ui-dist/package.json'));
export function documentation() {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'" });
    next();
  });
  router.get('/openapi.json', (_req, res) => res.type('application/json').send(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8')));
  router.get('/docs', (_req, res) => res.type('html').send('<!doctype html><html><head><title>WorkSphere API</title><link rel="stylesheet" href="/docs/assets/swagger-ui.css"></head><body><div id="swagger-ui"></div><script src="/docs/assets/swagger-ui-bundle.js"></script><script src="/docs/init.js"></script></body></html>'));
  router.get('/docs/init.js', (_req, res) => res.type('application/javascript').send('SwaggerUIBundle({url:"/openapi.json",dom_id:"#swagger-ui",supportedSubmitMethods:[],persistAuthorization:false});'));
  router.use('/docs/assets', express.static(assets, { index: false, dotfiles: 'deny' }));
  return router;
}
