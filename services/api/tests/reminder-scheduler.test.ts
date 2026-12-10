import { expect, it } from "vitest";
import { reminderSchedulerEnvironment } from "../src/outbox/config.js";

it("bounds reminder scan configuration and requires database credentials", () => {
  const parsed=reminderSchedulerEnvironment.parse({POSTGRES_PASSWORD:"synthetic"});
  expect(parsed).toMatchObject({REMINDER_POLL_MS:300_000,REMINDER_BATCH_SIZE:500,
    REMINDER_ORGANIZATION_BATCH_SIZE:50,REMINDER_CATCHUP_MS:86_400_000});
  expect(reminderSchedulerEnvironment.safeParse({POSTGRES_PASSWORD:"synthetic",REMINDER_BATCH_SIZE:"501"}).success).toBe(false);
  expect(reminderSchedulerEnvironment.safeParse({POSTGRES_PASSWORD:"synthetic",REMINDER_CATCHUP_MS:"86400001"}).success).toBe(false);
  expect(reminderSchedulerEnvironment.safeParse({}).success).toBe(false);
});
