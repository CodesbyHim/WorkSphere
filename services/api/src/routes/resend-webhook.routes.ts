import { createHash } from "node:crypto";
import { Router } from "express";
import type { Redis } from "ioredis";
import { Webhook } from "svix";
import { z } from "zod";
import type { PrismaClient } from "../generated/prisma/client.js";

const supported = z.object({
  type: z.enum(["email.delivered", "email.bounced"]),
  created_at: z.iso.datetime({ offset: true }),
  data: z.object({ email_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }),
});
const envelope = z.object({ type: z.string().min(1).max(100) });
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function createResendWebhookRoutes(prisma: PrismaClient, redis: Redis,
  ensureRedisReady: () => Promise<void>, secret: string) {
  const router = Router();
  const verifier = new Webhook(secret);
  router.post("/", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const reject = (status: number, code: string) => res.status(status).json({ error: { code,
      message: "Webhook request could not be accepted.", requestId: res.getHeader("X-Request-Id") } });
    if (!Buffer.isBuffer(req.body)) return reject(415, "UNSUPPORTED_BODY");
    const id = req.get("svix-id"), timestamp = req.get("svix-timestamp"), signature = req.get("svix-signature");
    if (!id || !timestamp || !signature || id.length > 256 || signature.length > 1024 ||
        !/^\d{10}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp) * 1000) > 300_000) {
      return reject(401, "INVALID_SIGNATURE");
    }
    try {
      await ensureRedisReady();
      const peer = digest(req.socket.remoteAddress ?? "unknown");
      const count = await redis.eval("local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n",
        1, `webhook:resend:${peer}`, 60) as number;
      if (count > 120) return reject(429, "RATE_LIMITED");
    } catch { return reject(503, "TEMPORARILY_UNAVAILABLE"); }
    let body: unknown;
    try { body = verifier.verify(req.body.toString("utf8"), { "svix-id": id, "svix-timestamp": timestamp,
      "svix-signature": signature }); }
    catch (error) { return reject(error instanceof SyntaxError ? 400 : 401,
      error instanceof SyntaxError ? "INVALID_BODY" : "INVALID_SIGNATURE"); }
    const event = envelope.safeParse(body);
    if (!event.success) return reject(400, "INVALID_BODY");
    if (event.data.type !== "email.delivered" && event.data.type !== "email.bounced") return res.status(204).end();
    const parsed = supported.safeParse(body);
    if (!parsed.success) return reject(400, "INVALID_BODY");
    const { type, data } = parsed.data;
    const created = new Date(parsed.data.created_at);
    if (!Number.isFinite(created.getTime()) || created.getTime() > Date.now() + 300_000) return reject(400, "INVALID_BODY");
    try {
      await prisma.$transaction(async tx => {
        const delivery = await tx.$queryRaw<Array<{ id: string; organization_id: string | null; scope: string }>>`
          SELECT id, organization_id, scope FROM email_deliveries WHERE provider='resend'
          AND provider_message_id=${data.email_id} AND state<>'compacted' LIMIT 1 FOR UPDATE`;
        const linked = delivery[0];
        const inserted = await tx.$queryRaw<Array<{ id: string }>>`
          INSERT INTO email_webhook_events (organization_id, scope, event_id_digest, event_type,
            provider_message_id, provider_created_at, delivery_id, state)
          VALUES (${linked?.organization_id ?? null}::uuid, ${linked?.scope ?? "tenant"}, ${digest(id)}, ${type},
            ${data.email_id}, ${created}, ${linked?.id ?? null}::uuid, ${linked ? "pending" : "unmatched"})
          ON CONFLICT (provider, event_id_digest) DO NOTHING RETURNING id`;
        if (linked && inserted[0]) {
          const identity = linked.scope === "identity";
          await tx.$executeRaw`INSERT INTO outbox_events (organization_id, scope, email_webhook_event_id, identity_webhook_id, kind, payload_version, payload)
            VALUES (${linked.organization_id}::uuid, ${linked.scope}, ${identity ? null : inserted[0].id}::uuid,
              ${identity ? inserted[0].id : null}::uuid, ${identity ? "identity.email_webhook" : "email.provider_event_received"}, ${identity ? 2 : 1},
              jsonb_build_object('eventId', ${inserted[0].id}::uuid::text, 'eventType', ${type}::text))`;
        }
      });
      return res.status(204).end();
    } catch { return reject(503, "TEMPORARILY_UNAVAILABLE"); }
  });
  return router;
}
