// Run with the target API container environment before restarting application processes.
const { Client } = require('/app/node_modules/pg');
const client = new Client({
  host: process.env.POSTGRES_HOST, port: Number(process.env.POSTGRES_PORT),
  database: process.env.POSTGRES_DB, user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD, connectionTimeoutMillis: 5000,
  query_timeout: 10000,
});
(async () => {
  await client.connect();
  const { rows: [role] } = await client.query(`SELECT current_user AS name,
    rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication AS elevated,
    has_schema_privilege(current_user, 'public', 'CREATE') AS schema_create,
    has_database_privilege(current_user, current_database(), 'CREATE') AS database_create,
    EXISTS (SELECT 1 FROM pg_roles granted WHERE granted.rolname <> current_user
      AND pg_has_role(current_user, granted.oid, 'MEMBER')) AS memberships,
    pg_has_role(current_user, 'worksphere_migrator', 'MEMBER') AS migrator
    FROM pg_roles WHERE rolname = current_user`);
  if (role.name !== 'worksphere_runtime' || role.elevated || role.schema_create || role.database_create || role.memberships || role.migrator)
    throw Error('Runtime role is elevated');
  const { rows } = await client.query(`SELECT c.relname,
    has_table_privilege(current_user, c.oid, 'SELECT') AS readable,
    has_table_privilege(current_user, c.oid, 'INSERT') AS insertable,
    has_table_privilege(current_user, c.oid, 'UPDATE') AS updatable,
    has_table_privilege(current_user, c.oid, 'DELETE') AS deletable,
    has_table_privilege(current_user, c.oid, 'TRUNCATE') AS truncatable,
    has_table_privilege(current_user, c.oid, 'TRIGGER') OR
      has_table_privilege(current_user, c.oid, 'REFERENCES') AS ddl,
    pg_has_role(current_user, c.relowner, 'USAGE') AS owned
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind IN ('r','p')`);
  if (!rows.length) throw Error('No migrated tables');
  for (const row of rows) {
    const internal = row.relname === '_prisma_migrations';
    const canUpdate = !['audit_events', 'activity', 'organization_create_receipts'].includes(row.relname);
    const canDelete = [
      'team_memberships', 'workflow_rules', 'invitation_delivery_secrets', 'identity_delivery_secrets',
    ].includes(row.relname);
    if (row.owned || row.truncatable || row.ddl || (internal
      ? row.readable || row.insertable || row.updatable || row.deletable
      : !row.readable || !row.insertable || row.updatable !== canUpdate || row.deletable !== canDelete))
      throw Error('Runtime grants require operator review');
  }
})().catch(() => { console.error('Runtime privilege verification failed; review grants before restarting.'); process.exitCode=1; })
  .finally(() => client.end());
