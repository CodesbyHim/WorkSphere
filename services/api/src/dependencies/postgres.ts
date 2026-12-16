import { Pool } from "pg";
import type { ApiEnvironment } from "../config/env.js";
import { operationalLog } from "../observability.js";

type PostgresConfig = Pick<ApiEnvironment, "POSTGRES_HOST" | "POSTGRES_PORT" |
  "POSTGRES_DB" | "POSTGRES_USER" | "POSTGRES_PASSWORD">;

export function createPostgresPool(config: PostgresConfig, max = 5): Pool {
  const pool = new Pool({
    host: config.POSTGRES_HOST,
    port: config.POSTGRES_PORT,
    database: config.POSTGRES_DB,
    user: config.POSTGRES_USER,
    password: config.POSTGRES_PASSWORD,
    max,
    connectionTimeoutMillis: 750,
    statement_timeout: 750,
    query_timeout: 1_000,
    idleTimeoutMillis: 10_000,
  });
  pool.on("error", () => operationalLog("dependency.unavailable","warn",{component:"postgres",dependency:"postgres",outcome:"failure",errorCode:"POSTGRES_UNAVAILABLE"}));
  return pool;
}
