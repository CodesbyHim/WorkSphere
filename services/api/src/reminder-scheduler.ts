import { createPostgresPool } from "./dependencies/postgres.js";
import { reminderSchedulerEnvironment } from "./outbox/config.js";
import { createReminderScheduler } from "./reminders/scheduler.js";

async function main() {
  const parsed = reminderSchedulerEnvironment.safeParse(process.env);
  if (!parsed.success) { console.error("Invalid reminder scheduler environment."); process.exitCode = 1; return; }
  const pool = createPostgresPool(parsed.data, 2);
  const scheduler = createReminderScheduler(pool, parsed.data, undefined, code => console.warn(code));
  const controller = new AbortController();
  let closing: Promise<void> | undefined;
  const stop = () => { controller.abort(); closing ??= pool.end(); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
  if (process.platform === "win32") process.on("SIGBREAK", stop);
  console.log("REMINDER_SCHEDULER_STARTED");
  try { await scheduler.run(controller.signal); }
  finally {
    stop();
    const deadline = setTimeout(() => { console.error("REMINDER_SHUTDOWN_DEADLINE"); process.exit(1); }, 10_000).unref();
    try { await closing; }
    finally { clearTimeout(deadline); process.off("SIGTERM", stop); process.off("SIGINT", stop); process.off("SIGBREAK", stop); }
    console.log("REMINDER_SCHEDULER_STOPPED");
  }
}
void main().catch(() => { console.error("REMINDER_SCHEDULER_FAILED"); process.exitCode = 1; });
