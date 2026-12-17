import type { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { createRecoveryService } from "../src/recovery/service.js";

function serviceFor(authorized: boolean) {
  const statements: string[] = [];
  const states = {
    outbox_events: { pending: 3, dispatched: 0, leased: 2, failed: 1_004 },
    analytics_jobs: { pending: 4, dispatched: 1, leased: 0, failed: 2 },
  };
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("pg_has_role")) return { rows: [{ allowed: authorized }] };
      const table = sql.includes("FROM outbox_events ") ? "outbox_events" :
        sql.includes("FROM analytics_jobs ") ? "analytics_jobs" : undefined;
      if (table) return { rows: Object.entries(states[table]).map(([state, count]) =>
        ({ state, count: String(Math.min(count, 1_001)) })) };
      return { rows: [] };
    },
    release: vi.fn(),
  };
  const pool = { connect: async () => client } as unknown as Pool;
  return { service: createRecoveryService(pool), statements, states };
}

it("reports bounded per-state counts for outbox and analytics jobs read-only", async () => {
  const { service, statements, states } = serviceFor(true);
  const result = await service.summary();

  expect(result).toEqual({
    sampleLimitPerState: 1_000,
    counts: {
      outbox_events: {
        pending: { count: 3, capped: false }, dispatched: { count: 0, capped: false },
        leased: { count: 2, capped: false }, failed: { count: 1_000, capped: true },
      },
      analytics_jobs: {
        pending: { count: 4, capped: false }, dispatched: { count: 1, capped: false },
        leased: { count: 0, capped: false }, failed: { count: 2, capped: false },
      },
    },
  });
  expect(statements[0]).toBe("BEGIN READ ONLY");
  expect(statements).toContain("SET LOCAL statement_timeout='2s'");
  expect(statements.filter(sql => sql.includes("GROUP BY state"))).toHaveLength(2);
  expect(statements.every(sql => !sql.includes("GROUP BY state") || (sql.match(/LIMIT 1001/g) ?? []).length === 4)).toBe(true);
  expect(statements.some(sql => /\b(INSERT|UPDATE|DELETE)\b/i.test(sql))).toBe(false);
  expect(states.outbox_events.failed).toBe(1_004);
});

it("rejects summary callers without the recovery operator role", async () => {
  const { service, statements } = serviceFor(false);

  await expect(service.summary()).rejects.toMatchObject({ code: "OPERATOR_ROLE_REQUIRED" });
  expect(statements).toContain("BEGIN READ ONLY");
  expect(statements.some(sql => sql.includes("GROUP BY state"))).toBe(false);
  expect(statements.some(sql => /\b(INSERT|UPDATE|DELETE)\b/i.test(sql))).toBe(false);
});
