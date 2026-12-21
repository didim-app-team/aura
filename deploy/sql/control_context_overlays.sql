BEGIN;
CREATE UNIQUE INDEX IF NOT EXISTS source_meta_kind_id ON source_meta(id,kind);
CREATE UNIQUE INDEX IF NOT EXISTS personal_secret_owner ON control_user_secrets(tenant_id,principal_id,id);

-- A platform catalog source may belong to a different tenant. Authorization
-- is checked by Control, both on assignment and at execution.
CREATE TABLE IF NOT EXISTS control_overlays (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  principal_id text NOT NULL CHECK (btrim(principal_id) <> ''),
  source_meta_id uuid NOT NULL,
  kind text NOT NULL,
  context_agent_id uuid,
  context_kind text GENERATED ALWAYS AS ('agent'::text) STORED,
  revision bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,principal_id,id),
  CHECK ((kind='agent' AND context_agent_id IS NULL) OR
         (kind='mcp' AND context_agent_id IS NOT NULL)),
  FOREIGN KEY(source_meta_id,kind) REFERENCES source_meta(id,kind) ON DELETE CASCADE,
  FOREIGN KEY(context_agent_id,context_kind) REFERENCES source_meta(id,kind) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS overlay_agent ON control_overlays(tenant_id,principal_id,source_meta_id)
  WHERE context_agent_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS overlay_mcp ON control_overlays(tenant_id,principal_id,source_meta_id,context_agent_id)
  WHERE context_agent_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS control_overlay_bindings (
  tenant_id uuid NOT NULL,
  principal_id text NOT NULL,
  overlay_id uuid NOT NULL,
  input_name text NOT NULL CHECK (btrim(input_name) <> ''),
  user_secret_id uuid,
  value jsonb CHECK (value <> 'null'::jsonb),
  assigned_by_admin boolean NOT NULL,
  PRIMARY KEY(overlay_id,input_name),
  CHECK ((user_secret_id IS NULL) <> (value IS NULL)),
  FOREIGN KEY(tenant_id,principal_id,overlay_id)
    REFERENCES control_overlays(tenant_id,principal_id,id) ON DELETE CASCADE,
  FOREIGN KEY(tenant_id,principal_id,user_secret_id)
    REFERENCES control_user_secrets(tenant_id,principal_id,id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS overlay_secret_usage ON control_overlay_bindings(user_secret_id);
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['control_overlays','control_overlay_bindings'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_scope ON %I',tbl);
    EXECUTE format('CREATE POLICY tenant_scope ON %I USING
      (tenant_id::text=current_setting(''app.tenant_id'',true))
      WITH CHECK (tenant_id::text=current_setting(''app.tenant_id'',true))',tbl);
  END LOOP;
END $$;
COMMIT;
