-- Overlays keyed by (principal, target bundle version) + delegated principals
-- (deploy/docs/overlay.md §2 · §3). Apply after control_meta.sql · control_acl.sql ·
-- control_user_secrets.sql. Non-destructive ensure; converts the earlier per-agent
-- column shape (context_agent_id) in place.
BEGIN;
CREATE UNIQUE INDEX IF NOT EXISTS source_meta_kind_id ON source_meta(id,kind);
CREATE UNIQUE INDEX IF NOT EXISTS personal_secret_owner ON control_user_secrets(tenant_id,principal_id,id);

-- P(S, A): the principal S acting through agent version A. Issued by svc-control only.
-- The relation lives here, never as a field of the principal itself.
CREATE TABLE IF NOT EXISTS control_principal_delegations (
  principal_id        text PRIMARY KEY,
  tenant_id           uuid NOT NULL,
  on_behalf_of        text NOT NULL CHECK (btrim(on_behalf_of) <> ''),
  via_source_meta_id  uuid NOT NULL,
  via_kind            text GENERATED ALWAYS AS ('agent'::text) STORED,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_control_principal_delegations UNIQUE (tenant_id, on_behalf_of, via_source_meta_id),
  CONSTRAINT chk_control_principal_delegations_self CHECK (principal_id <> on_behalf_of),
  CONSTRAINT fk_control_principal_delegations_agent FOREIGN KEY (via_source_meta_id, via_kind)
    REFERENCES source_meta(id, kind) ON DELETE CASCADE
);

-- A platform catalog source may belong to a different tenant. Authorization
-- is checked by Control, both on assignment and at execution.
CREATE TABLE IF NOT EXISTS control_overlays (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  principal_id text NOT NULL CHECK (btrim(principal_id) <> ''),
  source_meta_id uuid NOT NULL,
  kind text NOT NULL,
  revision bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,principal_id,id),
  FOREIGN KEY(source_meta_id,kind) REFERENCES source_meta(id,kind) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS control_overlay_bindings (
  tenant_id uuid NOT NULL,
  principal_id text NOT NULL,
  overlay_id uuid NOT NULL,
  input_name text NOT NULL CHECK (btrim(input_name) <> ''),
  user_secret_id uuid,
  secret_owner_id text,
  value jsonb CHECK (value <> 'null'::jsonb),
  assigned_by_admin boolean NOT NULL,
  PRIMARY KEY(overlay_id,input_name),
  CHECK ((user_secret_id IS NULL) <> (value IS NULL))
);

-- Convert the earlier shape: one delegated principal per (principal, context agent).
DO $$
DECLARE fk record;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'control_overlays'
                AND column_name = 'context_agent_id') THEN
    -- Owner sees every tenant's rows only without FORCE; restored at the end of this file.
    ALTER TABLE control_overlays NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE control_overlay_bindings NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE control_principal_delegations NO FORCE ROW LEVEL SECURITY;
    INSERT INTO control_principal_delegations (principal_id, tenant_id, on_behalf_of, via_source_meta_id)
    SELECT gen_random_uuid()::text, d.tenant_id, d.principal_id, d.context_agent_id
      FROM (SELECT DISTINCT tenant_id, principal_id, context_agent_id
              FROM control_overlays WHERE context_agent_id IS NOT NULL) d
    ON CONFLICT (tenant_id, on_behalf_of, via_source_meta_id) DO NOTHING;
    ALTER TABLE control_overlay_bindings ADD COLUMN IF NOT EXISTS secret_owner_id text;
    UPDATE control_overlay_bindings SET secret_owner_id = principal_id
     WHERE user_secret_id IS NOT NULL AND secret_owner_id IS NULL;
    FOR fk IN SELECT conname FROM pg_constraint
               WHERE conrelid = 'control_overlay_bindings'::regclass AND contype = 'f' LOOP
      EXECUTE format('ALTER TABLE control_overlay_bindings DROP CONSTRAINT %I', fk.conname);
    END LOOP;
    UPDATE control_overlay_bindings b SET principal_id = d.principal_id
      FROM control_overlays o JOIN control_principal_delegations d
        ON d.tenant_id = o.tenant_id AND d.on_behalf_of = o.principal_id
       AND d.via_source_meta_id = o.context_agent_id
     WHERE b.overlay_id = o.id;
    UPDATE control_overlays o SET principal_id = d.principal_id
      FROM control_principal_delegations d
     WHERE d.tenant_id = o.tenant_id AND d.on_behalf_of = o.principal_id
       AND d.via_source_meta_id = o.context_agent_id;
    -- Drops the per-kind CHECK, the agent FK and both partial unique indexes with it.
    ALTER TABLE control_overlays DROP COLUMN context_agent_id CASCADE;
    ALTER TABLE control_overlays DROP COLUMN IF EXISTS context_kind;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_control_overlays_target
  ON control_overlays(tenant_id, principal_id, source_meta_id);
CREATE INDEX IF NOT EXISTS overlay_secret_usage ON control_overlay_bindings(user_secret_id);
CREATE INDEX IF NOT EXISTS idx_control_principal_delegations_subject
  ON control_principal_delegations(tenant_id, on_behalf_of);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_control_overlay_bindings_overlay'
                   AND conrelid = 'control_overlay_bindings'::regclass) THEN
    ALTER TABLE control_overlay_bindings ADD CONSTRAINT fk_control_overlay_bindings_overlay
      FOREIGN KEY (tenant_id, principal_id, overlay_id)
      REFERENCES control_overlays(tenant_id, principal_id, id) ON DELETE CASCADE;
  END IF;
  -- A binding may reference only a secret its owner holds; for P(S, A) the owner is S.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_control_overlay_bindings_secret'
                   AND conrelid = 'control_overlay_bindings'::regclass) THEN
    ALTER TABLE control_overlay_bindings ADD CONSTRAINT fk_control_overlay_bindings_secret
      FOREIGN KEY (tenant_id, secret_owner_id, user_secret_id)
      REFERENCES control_user_secrets(tenant_id, principal_id, id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_control_overlay_bindings_owner'
                   AND conrelid = 'control_overlay_bindings'::regclass) THEN
    ALTER TABLE control_overlay_bindings ADD CONSTRAINT chk_control_overlay_bindings_owner
      CHECK ((user_secret_id IS NULL) = (secret_owner_id IS NULL));
  END IF;
END $$;

-- Delegation never nests: S itself must not be a delegated principal.
CREATE OR REPLACE FUNCTION control_delegation_guard() RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM control_principal_delegations WHERE principal_id = NEW.on_behalf_of) THEN
    RAISE EXCEPTION 'delegation_nested' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS control_delegation_guard ON control_principal_delegations;
CREATE TRIGGER control_delegation_guard BEFORE INSERT ON control_principal_delegations
  FOR EACH ROW EXECUTE FUNCTION control_delegation_guard();

-- A removed delegated principal takes its overlays with it (bindings cascade). Secrets stay.
CREATE OR REPLACE FUNCTION control_delegation_cleanup() RETURNS trigger AS $$
BEGIN
  DELETE FROM control_overlays WHERE tenant_id = OLD.tenant_id AND principal_id = OLD.principal_id;
  RETURN OLD;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS control_delegation_cleanup ON control_principal_delegations;
CREATE TRIGGER control_delegation_cleanup AFTER DELETE ON control_principal_delegations
  FOR EACH ROW EXECUTE FUNCTION control_delegation_cleanup();

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['control_overlays','control_overlay_bindings','control_principal_delegations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_scope ON %I',tbl);
    EXECUTE format('CREATE POLICY tenant_scope ON %I USING
      (tenant_id::text=current_setting(''app.tenant_id'',true))
      WITH CHECK (tenant_id::text=current_setting(''app.tenant_id'',true))',tbl);
  END LOOP;
END $$;
COMMIT;
