const process = require("node:process");
const { setTimeout, clearTimeout } = require("node:timers");
// Dependency probe for non-HTTP processes. Process activity is monitored through logs/queue age.
const { Client } = require("pg");
const { Redis } = require("ioredis");
const deadline = setTimeout(() => process.exit(1), 4000);
(async () => {
  const client = new Client({host: process.env.POSTGRES_HOST, port: Number(process.env.POSTGRES_PORT),
    database: process.env.POSTGRES_DB, user: process.env.POSTGRES_USER, password: process.env.POSTGRES_PASSWORD,
    connectionTimeoutMillis: 1500, statement_timeout: 1500});
  let redis;
  try {
    await client.connect();
    await client.query("SELECT 1 FROM organizations LIMIT 1");
    redis = new Redis({host: process.env.REDIS_HOST, port: Number(process.env.REDIS_PORT),
      password: process.env.REDIS_PASSWORD, lazyConnect: true, connectTimeout: 1000,
      maxRetriesPerRequest: 0, retryStrategy: () => null, enableOfflineQueue: false});
    redis.on("error", () => {});
    await redis.connect();
    if (await redis.ping() !== "PONG") throw new Error();
  } finally {
    redis?.disconnect();
    await client.end();
  }
})().then(() => {clearTimeout(deadline);}, () => {clearTimeout(deadline); process.exitCode = 1;});
