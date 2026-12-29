CREATE TABLE organization_create_receipts (
  creator_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  operation_id uuid NOT NULL,
  fingerprint bytea NOT NULL CHECK (octet_length(fingerprint) = 32),
  organization_id uuid NOT NULL UNIQUE REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (creator_id, operation_id)
);

CREATE INDEX organization_create_receipts_creator_id_created_at_idx
  ON organization_create_receipts (creator_id, created_at);
CREATE INDEX organization_create_receipts_created_at_idx ON organization_create_receipts (created_at);

-- Run in a recurring maintenance job as the migration owner. The API role
-- can insert receipts and read them for replay and quotas.
CREATE FUNCTION retire_organization_create_receipts() RETURNS integer
LANGUAGE sql
SET search_path = pg_catalog, public
AS $$
  WITH batch AS (
    SELECT creator_id, operation_id
    FROM public.organization_create_receipts
    WHERE created_at < statement_timestamp() - interval '90 days'
    ORDER BY created_at, creator_id, operation_id
    LIMIT 1000 FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM public.organization_create_receipts receipt
    USING batch
    WHERE (receipt.creator_id, receipt.operation_id) = (batch.creator_id, batch.operation_id)
    RETURNING 1
  )
  SELECT count(*)::integer FROM removed;
$$;
REVOKE EXECUTE ON FUNCTION retire_organization_create_receipts() FROM PUBLIC;
