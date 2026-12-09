import type { Redis } from "ioredis";

type Connection = Pick<Redis, "status" | "connect" | "disconnect">;

export function createRedisLifecycle(redis: Connection) {
  let connecting: Promise<void> | undefined;
  let closed = false;

  return {
    ensureReady(): Promise<void> {
      if (closed) return Promise.reject(new Error("Redis dependency is closed."));
      if (redis.status === "ready") return Promise.resolve();
      // Connection and command deadlines are set on the ioredis client.
      connecting ??= redis.connect().finally(() => { connecting = undefined; });
      return connecting;
    },
    close() {
      closed = true;
      redis.disconnect();
    },
  };
}
