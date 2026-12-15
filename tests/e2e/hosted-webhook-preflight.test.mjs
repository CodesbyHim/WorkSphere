import { test } from "node:test";
import { strict as assert } from "node:assert";
import { preflightWebhook, validateWebhookUrl, webhookPath } from "./hosted-webhook-preflight.mjs";
import { inspectDisposableWebhook } from "./hosted-invitation-diagnostics.mjs";

const endpoint = `https://synthetic.trycloudflare.com${webhookPath}`;
const ngrokEndpoint = `https://synthetic.ngrok-free.dev${webhookPath}`;

test("accepts exact Cloudflare and ngrok webhook URLs", () => {
  assert.equal(validateWebhookUrl(endpoint).href, endpoint);
  assert.equal(validateWebhookUrl(ngrokEndpoint).href, ngrokEndpoint);
});

test("rejects insecure, altered, and unapproved URLs", () => {
  for (const value of ["http://synthetic.trycloudflare.com" + webhookPath,
    "http://synthetic.ngrok-free.dev" + webhookPath,
    endpoint.slice(0, -1), ngrokEndpoint.slice(0, -1),
    endpoint + "?x=1", ngrokEndpoint + "#fragment", ngrokEndpoint.replace(".dev/", ".dev:8443/"),
    "https://user:pass@synthetic.ngrok-free.dev" + webhookPath,
    "https://synthetic.ngrok-free.dev.evil.test" + webhookPath,
    "https://example.com" + webhookPath]) {
    assert.throws(() => validateWebhookUrl(value));
  }
});

test("requires the API's signature rejection before sending", async () => {
  const request = async (_url, options) => {
    assert.equal(options.method, "POST");
    assert.equal(options.headers["svix-signature"], "v1,invalid");
    assert.equal(options.redirect, "manual");
    return new Response(JSON.stringify({ error: { code: "INVALID_SIGNATURE", requestId: "synthetic" } }), { status: 401 });
  };
  assert.equal(await preflightWebhook(endpoint, request), 401);
  await assert.rejects(preflightWebhook(endpoint, async () => new Response("", { status: 401 })));
  await assert.rejects(preflightWebhook(endpoint, async () => new Response("", { status: 404 })));
  await assert.rejects(preflightWebhook(endpoint, async () => { throw new Error("network"); }));
});

test("refuses any non-disposable database target", async () => {
  await assert.rejects(inspectDisposableWebhook("postgresql://user:password@127.0.0.1:5432/worksphere", 55434));
});
