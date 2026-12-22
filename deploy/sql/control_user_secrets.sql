-- Personal secrets (profile "시크릿 관리") + overlay key/value items (deploy/docs/bundle-inputs-user-secrets.md §9).
-- Values live only in K8s Secrets (ns aura-mcp-secrets); PG keeps metadata + refs.
-- Apply: non-destructive ensure for active tables; drops retired control_input_bindings.
-- Lab wipe: control_meta_reset.sql.

BEGIN;

CREATE TABLE IF NOT EXISTS control_user_secrets (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL,
  principal_id  TEXT NOT NULL,
  name          TEXT NOT NULL,
  description   TEXT,
  k8s_name      TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_control_user_secrets_name UNIQUE (tenant_id, principal_id, name),
  CONSTRAINT uq_control_user_secrets_k8s UNIQUE (k8s_name),
  CONSTRAINT chk_control_user_secrets_principal CHECK (char_length(btrim(principal_id)) >= 1),
  CONSTRAINT chk_control_user_secrets_name CHECK (char_length(btrim(name)) BETWEEN 1 AND 120)
);

CREATE INDEX IF NOT EXISTS idx_control_user_secrets_principal
  ON control_user_secrets (tenant_id, principal_id);

ALTER TABLE control_user_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_user_secrets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS control_user_secrets_tenant ON control_user_secrets;
CREATE POLICY control_user_secrets_tenant ON control_user_secrets
  FOR ALL USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

-- Overlay child items: (overlay_id, key) -> plain JSON value OR user_secret_id OR shared secret_ref.
-- Replaces legacy user_meta.config / user_meta.secrets_ref / control_input_bindings.
CREATE TABLE IF NOT EXISTS user_meta_items (
  tenant_id       UUID NOT NULL,
  overlay_id      UUID NOT NULL REFERENCES user_meta (id) ON DELETE CASCADE,
  key             TEXT NOT NULL,
  value           JSONB,
  user_secret_id  UUID REFERENCES control_user_secrets (id) ON DELETE RESTRICT,
  secret_ref      TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (overlay_id, key),
  CONSTRAINT chk_user_meta_items_key CHECK (char_length(btrim(key)) >= 1),
  CONSTRAINT chk_user_meta_items_one CHECK (
    ((value IS NOT NULL)::int + (user_secret_id IS NOT NULL)::int + (secret_ref IS NOT NULL)::int) = 1
  )
);

CREATE INDEX IF NOT EXISTS idx_user_meta_items_secret
  ON user_meta_items (user_secret_id) WHERE user_secret_id IS NOT NULL;

ALTER TABLE user_meta_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_meta_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS user_meta_items_tenant ON user_meta_items;
CREATE POLICY user_meta_items_tenant ON user_meta_items
  FOR ALL USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

-- Retired bindings table replaced by user_meta + user_meta_items.
DROP TABLE IF EXISTS control_input_bindings CASCADE;

COMMIT;
