# Hosted integration verification

Use this procedure only after hosted testing is authorized. The runner creates fresh, no-volume PostgreSQL and Redis containers, applies the current migrations, binds API/proxy listeners to loopback, and removes the containers when stopped. Keep `.env.hosted` local and never print it. Do not run the usual Compose database stack for this verification.

For hosted email flows, set both `FRONTEND_ORIGIN` and `AUTH_TRUSTED_ORIGIN` in `.env.hosted` to exactly `http://127.0.0.1:3400` (no trailing slash). The browser origin, generated invitation links, and authentication CSRF origin must match. The runner explicitly uses this same origin for its hosted invitation check.

When using `onboarding@resend.dev`, set `RESEND_TEST_SENDER_RECIPIENT` privately in `.env.hosted` to the registered Resend mailbox. Use that same mailbox for the runner's `RESEND_TEST_RECIPIENT` input. With a verified sending domain, set only the runner input.

## Resend webhook forwarding

In a terminal at the repository root, start the disposable database, Redis, and local API:

```powershell
node --env-file=.env.hosted tests/e2e/run.mjs --serve-api
```

In a second terminal start the raw streaming loopback relay:

```powershell
node tests/e2e/resend-webhook-forwarder.mjs
```

It listens only on `127.0.0.1:8787`, forwards only `POST /api/v1/webhooks/resend/` to the API at `127.0.0.1:4400`, and streams the original body with the content-type/length and `svix-id`, `svix-timestamp`, and `svix-signature` headers. Other paths, methods, and query-string variants receive 404. It does not log request bodies or signature headers.
For accepted POSTs it logs only whether the upstream returned a status, the downstream status, and elapsed milliseconds. A 404 for `GET /` confirms only that the restricted relay is reachable; it does not check the webhook route.

In a third terminal start a Cloudflare Quick Tunnel or an ngrok tunnel to the relay:

```powershell
cloudflared tunnel --url http://127.0.0.1:8787
```

For ngrok, use `ngrok http 8787` instead.

Copy the HTTPS public URL from the tunnel output. The runner accepts a single hostname under `trycloudflare.com` or `ngrok-free.dev`. Register the exact webhook endpoint in Resend, with the corresponding signing secret configured in `.env.hosted`:

```text
https://<random-host>.trycloudflare.com/api/v1/webhooks/resend/
```

For ngrok, use `https://<random-host>.ngrok-free.dev/api/v1/webhooks/resend/`.

Select the `email.delivered` and `email.bounced` event types. A signed provider test event can verify receipt without sending an email. If it is a supported delivery event without a matching local delivery, it is recorded as unmatched; other signed event types receive a safe 204 acknowledgement. This API-only smoke does not start workers or verify delivery reconciliation.

## Invitation delivery and reconciliation

Use this single opt-in browser run for the remaining workflow check. It sends exactly one real invitation email to the controlled test inbox you set in `RESEND_TEST_RECIPIENT`; run it only when ready to send that email. It provisions disposable PostgreSQL/Redis, applies migrations, seeds fixture owner accounts, and starts the web app, API, and the required workers.

In the first PowerShell terminal at the repository root:

```powershell
$env:RESEND_TEST_RECIPIENT = "<controlled-test-inbox>"
node --env-file=.env.hosted tests/e2e/run.mjs --hosted-invitation
Remove-Item Env:RESEND_TEST_RECIPIENT
```

Wait for the runner's disposable-stack-ready prompt. In a second terminal start the exact-route relay:

```powershell
node tests/e2e/resend-webhook-forwarder.mjs
```

In a third terminal start a Cloudflare or ngrok tunnel to the relay:

```powershell
cloudflared tunnel --url http://127.0.0.1:8787
```

For ngrok, use `ngrok http 8787` instead.

Update the Resend webhook URL to `https://<random-host>.trycloudflare.com/api/v1/webhooks/resend/` or `https://<random-host>.ngrok-free.dev/api/v1/webhooks/resend/` using the hostname printed by the tunnel. Paste that **full URL** at the runner prompt and press Enter. Before any invitation is sent, the runner confirms the dispatcher, email worker and webhook worker are running, then POSTs a synthetic invalid signature to that exact public URL. It proceeds only if the API responds with HTTP 401, `INVALID_SIGNATURE`, and a request ID. This preflight creates no webhook event and sends no email. A failed preflight stops the browser run; check the current tunnel URL, exact path, relay and API before another attempt. The browser check then creates an organization as the fixture owner, issues one invitation, and keeps the existing 180-second delivery assertion. It verifies the authoritative invitation directory status is `delivered` and the listing omits bearer tokens, provider message identifiers, internal errors, and delivery secrets. The test does not print the inbox address or message contents.

Required background services are the API, outbox dispatcher, email worker, and webhook worker. The runner also starts the local web app and analytics readiness service. No notification or attachment worker is needed. On failure after stack readiness, the runner keeps the disposable services up for at most 60 seconds, printing read-only aggregate counts of delivery states, webhook receipt/correlation states, and webhook outbox states every 15 seconds. These summaries contain no email addresses, tokens, signatures, provider IDs or row IDs. The helper refuses any database target other than the runner's loopback `worksphere_test` connection. A missing webhook event indicates no accepted signed callback; an unmatched event indicates receipt without a delivery match; a pending/processed event and outbox state distinguish queue processing. Use the relay's sanitized POST status log and Cloudflared's connection diagnostics to locate failures before the API. Press Ctrl+C to end the diagnostic window early. The runner then removes its disposable database and Redis containers. It does not issue another invitation. Stop the tunnel and relay after the browser run.

## Supabase Storage verification

Run the opt-in storage test against the configured private Supabase S3 endpoint. The command loads hosted settings into the disposable runner process without printing them; the runner overrides database and Redis settings with fresh local disposable services.

```powershell
node --env-file=.env.hosted tests/e2e/run.mjs --integration --integration-file=tests/attachments-supabase.integration.ts --integration-pool=forks
```

The test uploads only a short synthetic CSV under a random `attachments/` key, checks object size/content type/SHA-256 metadata through `HeadObject`, verifies listing, downloads using a short-lived presigned URL and compares the exact bytes and SHA-256, then deletes the object. A `finally` cleanup retries deletion after failures. This test does not send email.

Normal regression runs use disposable local RustFS for S3-compatible objects and Mailpit for SMTP; no external account is required. Supabase is the hosted storage provider verified by this project. Cloudflare R2 is also accepted by hosted S3 configuration but has not been verified against a hosted account here. Temporary public tunnels are only for reaching the local callback receiver during opt-in Resend verification; they do not represent production hosting. The runner accepts current HTTPS hostnames beneath `trycloudflare.com` and `ngrok-free.dev`, requires the exact callback path, and requires the API's HTTP 401 `INVALID_SIGNATURE` preflight before sending.
