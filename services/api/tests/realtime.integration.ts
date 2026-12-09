import { afterAll, expect, it } from "vitest";
import { Redis } from "ioredis";
import { createInvalidationTransport } from "../src/realtime/transport.js";

const port = Number(process.env.TEST_REDIS_PORT);
const password = process.env.TEST_REDIS_PASSWORD;
if (!port || !password) throw new Error("An isolated Redis test target is required.");
const config = { REDIS_HOST: "127.0.0.1", REDIS_PORT: port, REDIS_PASSWORD: password };
const producer = createInvalidationTransport(config);
const consumer = createInvalidationTransport(config);
afterAll(() => { producer.close(); consumer.close(); });

it("delivers validated invalidations across dedicated Redis connections", async () => {
  const event = { version: 1 as const, type: "tasks.changed" as const,
    organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    projectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    taskId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" };
  const received: unknown[] = [];
  const unsubscribe = consumer.subscribe(message => received.push(message));
  for (let i = 0; i < 30 && received.length === 0; i++) {
    producer.publish(event);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  expect(received).toContainEqual(event);
  const beforeReconnect = received.length;
  const admin = new Redis({ host: config.REDIS_HOST, port: config.REDIS_PORT,
    password: config.REDIS_PASSWORD, lazyConnect: true });
  try {
    await admin.connect();
    await admin.client("KILL", "TYPE", "PUBSUB");
  } finally { admin.disconnect(); }
  for (let i = 0; i < 50 && received.length === beforeReconnect; i++) {
    producer.publish(event);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  expect(received.length).toBeGreaterThan(beforeReconnect);
  producer.publish({ ...event, title: "private" } as never);
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(received.every(value => !Object.hasOwn(value as object, "title"))).toBe(true);
  unsubscribe();
});
