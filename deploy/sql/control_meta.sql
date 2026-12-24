-- control meta: tenant_meta + source_meta + user_meta + control_audit + RLS
-- Contract: ARCHITECTURE §1 #6 · §6.1 · deploy/docs/svc-control-resolve.md · deploy/docs/admin-ui.md
-- Non-goals: ACL/membership · OIDC. Admin HTTP + resolve Pooler = M6+.
-- Apply path: non-destructive (CREATE IF NOT EXISTS). Lab wipe: control_meta_reset.sql + init-control-meta.sh.

BEGIN;

-- Ops tenant catalog (alias). id = tenant UUID used everywhere else.
-- Platform ops table: RLS policies allow ALL (grants only to control-admin role).
CREATE TABLE IF NOT EXISTS tenant_meta (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name  TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_tenant_meta_display_name CHECK (char_length(btrim(display_name)) >= 1)
);

CREATE INDEX IF NOT EXISTS idx_tenant_meta_display_name ON tenant_meta (display_name);
-- Prompt/response text on trace spans only when on (deploy/docs/agent-observability-phoenix.md §4).
ALTER TABLE tenant_meta ADD COLUMN IF NOT EXISTS capture_content BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE tenant_meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_meta FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_meta_ops_all ON tenant_meta;
CREATE POLICY tenant_meta_ops_all ON tenant_meta
  FOR ALL
  USING (true)
  WITH CHECK (true);

-- Immutable versioned bundle/code definition (per tenant).
CREATE TABLE IF NOT EXISTS source_meta (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL,
  kind         TEXT NOT NULL,
  name         TEXT NOT NULL,
  version      TEXT NOT NULL,
  entrypoint   TEXT,                 -- module.path:attr (nodejs/python); NULL when custom
  function     TEXT,                 -- Fission Router Function name; custom only
  bundle_uri   TEXT NOT NULL,
  checksum     TEXT NOT NULL,
  sig_uri      TEXT,
  config       JSONB NOT NULL DEFAULT '{}'::jsonb,
  runtime      TEXT NOT NULL DEFAULT 'nodejs',
  status       TEXT NOT NULL DEFAULT 'active',
  ephemeral    BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_source_meta_kind CHECK (kind IN ('agent', 'mcp')),
  CONSTRAINT chk_source_meta_runtime CHECK (runtime IN ('nodejs', 'python', 'custom')),
  CONSTRAINT chk_source_meta_status CHECK (status IN ('pending', 'active', 'retired')),
  CONSTRAINT chk_source_meta_runtime_fields CHECK (
    (
      runtime = 'custom'
      AND function IS NOT NULL
      AND char_length(btrim(function)) >= 1
      AND entrypoint IS NULL
    )
    OR (
      runtime IN ('nodejs', 'python')
      AND function IS NULL
      AND entrypoint IS NOT NULL
      AND char_length(btrim(entrypoint)) >= 1
    )
  ),
  CONSTRAINT uq_source_meta_tenant_kind_name_version UNIQUE (tenant_id, kind, name, version)
);

CREATE INDEX IF NOT EXISTS idx_source_meta_lookup
  ON source_meta (tenant_id, kind, name, version);
CREATE INDEX IF NOT EXISTS idx_source_meta_status
  ON source_meta (tenant_id, status);

-- Existing clusters: CREATE TABLE IF NOT EXISTS skips new columns — ALTER first.
ALTER TABLE source_meta ADD COLUMN IF NOT EXISTS ephemeral BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_source_meta_ephemeral_created
  ON source_meta (tenant_id, ephemeral, created_at);

-- Bundle input items (deploy/docs/bundle-inputs-user-secrets.md): declarations only, no values.
-- secret_refs = admin secret refs per input ({ "<input>": "k8s:secret/<ns>/<name>#<key>" }).
ALTER TABLE source_meta ADD COLUMN IF NOT EXISTS inputs JSONB;
ALTER TABLE source_meta ADD COLUMN IF NOT EXISTS secret_refs JSONB;
-- External addresses this version may reach (deploy/docs/egress-registration.md): ["host:port", ...].
ALTER TABLE source_meta ADD COLUMN IF NOT EXISTS egress_hosts JSONB;
ALTER TABLE source_meta DROP CONSTRAINT IF EXISTS chk_source_meta_inputs_shape;
ALTER TABLE source_meta ADD CONSTRAINT chk_source_meta_inputs_shape CHECK (
  (inputs IS NULL OR jsonb_typeof(inputs) = 'array')
  AND (secret_refs IS NULL OR jsonb_typeof(secret_refs) = 'object')
  AND (egress_hosts IS NULL OR jsonb_typeof(egress_hosts) = 'array')
);

ALTER TABLE source_meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE source_meta FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS source_meta_tenant_isolation ON source_meta;
CREATE POLICY source_meta_tenant_isolation ON source_meta
  FOR ALL
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

-- aura-egress-proxy reads the active addresses of every tenant; only it sets this GUC.
DROP POLICY IF EXISTS source_meta_egress_read ON source_meta;
CREATE POLICY source_meta_egress_read ON source_meta
  FOR SELECT
  USING (
    current_setting('app.egress_reader', true) = 'on'
    AND status = 'active'
    AND egress_hosts IS NOT NULL
  );

-- Mutable overlay header + visibility (key/value items live in user_meta_items).
CREATE TABLE IF NOT EXISTS user_meta (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,
  source_meta_id  UUID NOT NULL REFERENCES source_meta (id) ON DELETE CASCADE,
  principal_id    TEXT NOT NULL,
  visibility      TEXT NOT NULL DEFAULT 'private',
  owner_principal TEXT,
  group_id        UUID,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_user_meta_visibility CHECK (visibility IN ('private', 'group', 'tenant')),
  CONSTRAINT uq_user_meta_source_principal UNIQUE (source_meta_id, principal_id)
);

-- Existing clusters: migrate user_meta header columns and drop legacy config/secrets_ref.
ALTER TABLE user_meta ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'private';
ALTER TABLE user_meta ADD COLUMN IF NOT EXISTS owner_principal TEXT;
ALTER TABLE user_meta ADD COLUMN IF NOT EXISTS group_id UUID;
ALTER TABLE user_meta DROP COLUMN IF EXISTS config;
ALTER TABLE user_meta DROP COLUMN IF EXISTS secrets_ref;
ALTER TABLE user_meta DROP CONSTRAINT IF EXISTS chk_user_meta_visibility;
ALTER TABLE user_meta ADD CONSTRAINT chk_user_meta_visibility
  CHECK (visibility IN ('private', 'group', 'tenant'));

CREATE INDEX IF NOT EXISTS idx_user_meta_principal
  ON user_meta (tenant_id, principal_id);

ALTER TABLE user_meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_meta FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS user_meta_tenant_isolation ON user_meta;
CREATE POLICY user_meta_tenant_isolation ON user_meta
  FOR ALL
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

-- Append-only admin audit (app UPDATE/DELETE forbidden).
CREATE TABLE IF NOT EXISTS control_audit (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL,
  actor          TEXT NOT NULL,
  action         TEXT NOT NULL,
  resource_type  TEXT NOT NULL,
  resource_id    TEXT NOT NULL,
  reason         TEXT,
  at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_control_audit_tenant_at
  ON control_audit (tenant_id, at DESC);

ALTER TABLE control_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_audit FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS control_audit_tenant_isolation ON control_audit;
CREATE POLICY control_audit_tenant_isolation ON control_audit
  FOR ALL
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

COMMIT;
