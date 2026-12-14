import { Redis } from "ioredis";
import { z } from "zod";

const uuid = z.string().uuid();
export const invalidation = z.discriminatedUnion("type", [
  z.object({ version: z.literal(1), type: z.literal("tasks.changed"), organizationId: uuid, projectId: uuid, taskId: uuid }).strict(),
  z.object({ version: z.literal(1), type: z.literal("comments.changed"), organizationId: uuid, projectId: uuid, taskId: uuid }).strict(),
  z.object({ version: z.literal(1), type: z.literal("milestones.changed"), organizationId: uuid, projectId: uuid }).strict(),
  z.object({ version: z.literal(1), type: z.literal("notifications.changed"), organizationId: uuid,
    recipientId: uuid, projectId: uuid, taskId: uuid }).strict(),
  z.object({ version: z.literal(1), type: z.literal("teams.changed"), organizationId: uuid }).strict(),
  z.object({ version: z.literal(1), type: z.literal("access.changed"), organizationId: uuid }).strict(),
]);
export type Invalidation = z.infer<typeof invalidation>;
const channel = "worksphere:invalidate:v1";

export function createInvalidationTransport(config: { REDIS_HOST: string; REDIS_PORT: number; REDIS_PASSWORD: string }) {
  const options = { host: config.REDIS_HOST, port: config.REDIS_PORT, password: config.REDIS_PASSWORD,
    lazyConnect: true, enableOfflineQueue: false, connectTimeout: 750, commandTimeout: 750,
    maxRetriesPerRequest: 0, retryStrategy: (attempt: number) => Math.min(attempt * 500, 5_000) };
  const publisher = new Redis(options);
  const subscriber = new Redis(options);
  let publisherConnection: Promise<void> | undefined;
  const connectPublisher = () => {
    if (publisher.status === "ready") return Promise.resolve();
    publisherConnection ??= publisher.connect().then(() => undefined).finally(() => { publisherConnection = undefined; });
    return publisherConnection;
  };
  void connectPublisher().catch(() => undefined);
  const listeners = new Set<(message: Invalidation) => void>();
  let closed = false;
  for (const connection of [publisher, subscriber]) connection.on("error", () => console.warn("Realtime Redis unavailable."));
  subscriber.on("message", (_channel, raw) => {
    if (raw.length > 512) return;
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return; }
    const parsed = invalidation.safeParse(value);
    if (parsed.success) for (const listener of listeners) listener(parsed.data);
  });
  subscriber.on("ready", () => { void subscriber.subscribe(channel).catch(() => undefined); });
  void subscriber.connect().catch(() => undefined);
  return {
    subscribe(listener: (message: Invalidation) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    publish(value: Invalidation) {
      if (closed) return;
      const parsed = invalidation.safeParse(value);
      if (!parsed.success) return;
      const send = async () => {
        await connectPublisher();
        await publisher.publish(channel, JSON.stringify(parsed.data));
      };
      let deadline: ReturnType<typeof setTimeout>;
      void Promise.race([send(), new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("timeout")), 1_000);
        deadline.unref(); })]).catch(() => console.warn("Realtime invalidation publication unavailable."))
        .finally(() => clearTimeout(deadline));
    },
    close() { closed = true; listeners.clear(); publisher.disconnect(); subscriber.disconnect(); },
  };
}
