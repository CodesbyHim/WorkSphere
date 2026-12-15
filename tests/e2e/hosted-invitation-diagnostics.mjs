import pg from "pg";

export async function inspectDisposableWebhook(databaseUrl, expectedPort) {
  const url = new URL(databaseUrl);
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" ||
      url.port !== String(expectedPort) || url.pathname !== "/worksphere_test" ||
      url.username !== "worksphere_fixture_writer") {
    throw new Error("Diagnostic database target is not the disposable test database.");
  }
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2_000,
    query_timeout: 2_000, statement_timeout: 2_000 });
  try {
    await client.connect();
    const [delivery, receipt, outbox] = await Promise.all([
      client.query("SELECT state, count(*)::int AS count FROM email_deliveries GROUP BY state ORDER BY state"),
      client.query("SELECT state, (delivery_id IS NOT NULL) AS correlated, count(*)::int AS count FROM email_webhook_events GROUP BY state, correlated ORDER BY state, correlated"),
      client.query("SELECT state, count(*)::int AS count FROM outbox_events WHERE kind='email.provider_event_received' GROUP BY state ORDER BY state"),
    ]);
    return { deliveries: delivery.rows, webhookEvents: receipt.rows, webhookOutbox: outbox.rows };
  } finally { await client.end().catch(() => {}); }
}
