-- Archive files under tenants/<tenant>/archive/ (deploy/docs/memory-archive.md). Write owner: svc-memory
-- (archive job) and compliance.erase (takes one person's rows out).
--   writing  — being written or checked; the rows are still in memory_items. May be deleted any time.
--   archived — the only copy of its rows. Set in the transaction that drops the partition.
--   discard  — replaced or emptied by an erasure; the object is still to be deleted.
-- An object without a row here is never deleted, only reported.

BEGIN;

CREATE TABLE IF NOT EXISTS memory_archive_files (
  tenant_id       UUID NOT NULL,
  object_key      TEXT NOT NULL,
  partition_name  TEXT NOT NULL,
  state           TEXT NOT NULL DEFAULT 'writing',
  row_count       BIGINT,
  sha256          TEXT,                    -- of the whole object
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived_at     TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, object_key),
  CONSTRAINT chk_memory_archive_files_state CHECK (state IN ('writing', 'archived', 'discard')),
  CONSTRAINT chk_memory_archive_files_archived
    CHECK (state <> 'archived' OR (row_count > 0 AND sha256 IS NOT NULL AND archived_at IS NOT NULL)),
  CONSTRAINT chk_memory_archive_files_key
    CHECK (starts_with(object_key, 'tenants/' || tenant_id::text || '/archive/'))
);

ALTER TABLE memory_archive_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_archive_files FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS memory_archive_files_tenant ON memory_archive_files;
CREATE POLICY memory_archive_files_tenant ON memory_archive_files
  FOR ALL USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

COMMIT;
