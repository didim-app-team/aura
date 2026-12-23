-- refs/ object lifecycle (deploy/docs/content-object-lifecycle.md). Write owner: svc-memory.
--   memory_object_deletions — deletion state. A row means "this key is being / has been deleted":
--                             no new reference to it may be stored.
--   memory_content_refs     — references that have no PG row of their own (archive files, reopened chat).
-- Who uploaded an object is a different fact: control_attachments.
--
-- Concurrency: a reference writer takes a SHARED advisory lock on the key and object GC an EXCLUSIVE
-- one, both until commit. So either GC sees the new reference and keeps the object, or the writer sees
-- the deletion row and fails. Relies on READ COMMITTED (each statement takes a fresh snapshot).
-- Apply after memory_items / memory_audit / agent_checkpoints (apply-memory-ddl.sh).

BEGIN;

CREATE TABLE IF NOT EXISTS memory_object_deletions (
  tenant_id      UUID NOT NULL,
  object_key     TEXT NOT NULL,
  state          TEXT NOT NULL,
  etag           TEXT NOT NULL,          -- the object that was judged; a replaced one is not deleted
  last_modified  TIMESTAMPTZ NOT NULL,
  claimed_at     TIMESTAMPTZ NOT NULL,
  deleted_at     TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, object_key),
  CONSTRAINT chk_memory_object_deletions_state CHECK (state IN ('pending', 'deleted')),
  CONSTRAINT chk_memory_object_deletions_key
    CHECK (starts_with(object_key, 'tenants/' || tenant_id::text || '/refs/'))
);
-- 'gc' or the compliance request that deletes the object (kept apart from GC's daily cap).
ALTER TABLE memory_object_deletions ADD COLUMN IF NOT EXISTS reason TEXT NOT NULL DEFAULT 'gc';
CREATE INDEX IF NOT EXISTS idx_memory_object_deletions_claimed
  ON memory_object_deletions (tenant_id, claimed_at);
CREATE INDEX IF NOT EXISTS idx_memory_object_deletions_pending
  ON memory_object_deletions (tenant_id) WHERE state = 'pending';

CREATE TABLE IF NOT EXISTS memory_content_refs (
  tenant_id      UUID NOT NULL,
  object_key     TEXT NOT NULL,
  ref_kind       TEXT NOT NULL,
  ref_id         TEXT NOT NULL,          -- archive: archive object key · chat: session_id/message id
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, object_key, ref_kind, ref_id),
  CONSTRAINT chk_memory_content_refs_kind CHECK (ref_kind IN ('archive', 'chat')),
  CONSTRAINT chk_memory_content_refs_id CHECK (char_length(btrim(ref_id)) >= 1)
);
CREATE INDEX IF NOT EXISTS idx_memory_content_refs_ref
  ON memory_content_refs (tenant_id, ref_kind, ref_id);

ALTER TABLE memory_object_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_object_deletions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS memory_object_deletions_tenant ON memory_object_deletions;
CREATE POLICY memory_object_deletions_tenant ON memory_object_deletions
  FOR ALL USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

ALTER TABLE memory_content_refs ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_content_refs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS memory_content_refs_tenant ON memory_content_refs;
CREATE POLICY memory_content_refs_tenant ON memory_content_refs
  FOR ALL USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

-- Lock id of one object key. GC uses the same function.
CREATE OR REPLACE FUNCTION memory_object_lock_id(object_key text) RETURNS bigint
  LANGUAGE sql IMMUTABLE AS $$ SELECT hashtextextended('aura:object:' || object_key, 0) $$;

-- In the database, so that every writer is covered whatever code path it uses. Runs as the table owner:
-- agent-invoke's login writes checkpoints but cannot read the deletion table (agent_db_role.sql).
CREATE OR REPLACE FUNCTION memory_guard_content_ref() RETURNS trigger LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  k text;
  old_k text;
BEGIN
  IF TG_ARGV[0] = 'metadata' THEN
    k := NEW.metadata #>> '{content_ref,key}';
    IF TG_OP = 'UPDATE' THEN old_k := OLD.metadata #>> '{content_ref,key}'; END IF;
  ELSIF TG_ARGV[0] = 'detail' THEN
    k := NEW.detail #>> '{content_ref,key}';
    IF TG_OP = 'UPDATE' THEN old_k := OLD.detail #>> '{content_ref,key}'; END IF;
  ELSIF TG_ARGV[0] = 'content_ref' THEN
    k := regexp_replace(NEW.content_ref, '^s3://[^/]+/', '');
    IF TG_OP = 'UPDATE' THEN old_k := regexp_replace(OLD.content_ref, '^s3://[^/]+/', ''); END IF;
  ELSE
    k := NEW.object_key;
    IF TG_OP = 'UPDATE' THEN old_k := OLD.object_key; END IF;
  END IF;
  IF k IS NULL OR k = old_k THEN
    RETURN NEW;
  END IF;
  -- GC looks for references under the owner's tenant only; a cross-tenant one would be invisible.
  IF NOT starts_with(k, 'tenants/' || NEW.tenant_id::text || '/') THEN
    RAISE EXCEPTION 'content_ref_tenant_mismatch' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(memory_object_lock_id(k));
  PERFORM 1 FROM memory_object_deletions d WHERE d.tenant_id = NEW.tenant_id AND d.object_key = k;
  IF FOUND THEN
    RAISE EXCEPTION 'content_ref_object_deleted' USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION memory_guard_content_ref() FROM PUBLIC;

DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT * FROM (VALUES
    ('memory_items', 'metadata'), ('memory_audit', 'detail'),
    ('agent_checkpoints', 'content_ref'), ('memory_content_refs', 'object_key')) AS v(tab, col)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger
                   WHERE tgrelid = to_regclass(t.tab) AND tgname = t.tab || '_content_ref_guard') THEN
      EXECUTE format(
        'CREATE TRIGGER %I BEFORE INSERT OR UPDATE OF %I ON %I FOR EACH ROW EXECUTE FUNCTION memory_guard_content_ref(%L)',
        t.tab || '_content_ref_guard', t.col, t.tab, t.col);
    END IF;
  END LOOP;
END $$;

COMMIT;
