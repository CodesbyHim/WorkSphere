import { expect, it } from "vitest";
import { operationalLog } from "../src/observability.js";

it("writes structured worker failure events with sanitized identifiers and no payload", () => {
  const writes: string[] = [];
  const original = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try {
    operationalLog("NOTIFICATION_PROCESSING_FAILED", "warn", {
      component: "notification-worker", outcome: "failure", errorCode: "DATABASE_UNAVAILABLE",
      eventId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    });
  } finally { process.stdout.write = original; }
  const event = JSON.parse(writes[0]!) as Record<string, unknown>;
  expect(event).toMatchObject({ service: "api", component: "notification-worker",
    event: "NOTIFICATION_PROCESSING_FAILED", severity: "warn", outcome: "failure",
    errorCode: "DATABASE_UNAVAILABLE", eventId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
  expect(event.timestamp).toEqual(expect.any(String));
  expect(writes.join()).not.toContain("recipient");
});
