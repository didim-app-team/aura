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

-- Who is named in which file: how an erase request finds people whose data is only in the archive.
-- Written with the file and gone with it. Rows that name nobody are not in here.
CREATE TABLE IF NOT EXISTS memory_archive_subjects (
  tenant_id     UUID NOT NULL,
  object_key    TEXT NOT NULL,
  principal_id  TEXT NOT NULL,
  row_count     BIGINT NOT NULL CHECK (row_count > 0),
  PRIMARY KEY (tenant_id, principal_id, object_key),
  FOREIGN KEY (tenant_id, object_key) REFERENCES memory_archive_files ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_memory_archive_subjects_file ON memory_archive_subjects (tenant_id, object_key);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['memory_archive_files', 'memory_archive_subjects'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL USING (tenant_id::text = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id::text = current_setting(''app.tenant_id'', true))', t || '_tenant', t);
  END LOOP;
END $$;

COMMIT;
