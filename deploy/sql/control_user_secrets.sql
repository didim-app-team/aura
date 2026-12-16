-- Personal secrets (profile "시크릿 관리") + input bindings (deploy/docs/bundle-inputs-user-secrets.md).
-- Values live only in K8s Secrets (ns aura-mcp-secrets); PG keeps metadata + refs.
-- Apply: non-destructive ensure. Lab wipe: control_meta_reset.sql.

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

-- (principal, source name, input) -> my secret or my plain value. Version independent.
CREATE TABLE IF NOT EXISTS control_input_bindings (
  tenant_id       UUID NOT NULL,
  principal_id    TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'mcp',
  source_name     TEXT NOT NULL,
  input_name      TEXT NOT NULL,
  user_secret_id  UUID REFERENCES control_user_secrets (id) ON DELETE RESTRICT,
  value           JSONB,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, principal_id, kind, source_name, input_name),
  CONSTRAINT chk_control_input_bindings_kind CHECK (kind IN ('agent', 'mcp')),
  CONSTRAINT chk_control_input_bindings_one CHECK ((user_secret_id IS NULL) <> (value IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_control_input_bindings_secret
  ON control_input_bindings (user_secret_id) WHERE user_secret_id IS NOT NULL;

ALTER TABLE control_input_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_input_bindings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS control_input_bindings_tenant ON control_input_bindings;
CREATE POLICY control_input_bindings_tenant ON control_input_bindings
  FOR ALL USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

COMMIT;
