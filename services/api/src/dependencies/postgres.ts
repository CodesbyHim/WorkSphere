import { Pool } from "pg";
import type { ApiEnvironment } from "../config/env.js";

export function createPostgresPool(config: ApiEnvironment): Pool {
  const pool = new Pool({
    host: config.POSTGRES_HOST,
    port: config.POSTGRES_PORT,
    database: config.POSTGRES_DB,
    user: config.POSTGRES_USER,
    password: config.POSTGRES_PASSWORD,
    max: 5,
    connectionTimeoutMillis: 750,
    statement_timeout: 750,
    query_timeout: 1_000,
    idleTimeoutMillis: 10_000,
  });
  pool.on("error", () => console.warn("Idle PostgreSQL connection lost."));
  return pool;
}
