-- Local AuthN credentials (chat-authn-edge.md · mode=local).
-- One-way bcrypt hashes only. Not user_meta. Write: svc-control / aura-auth admin.
-- Apply: CREATE IF NOT EXISTS. Lab wipe may DROP via control_local_auth_reset (optional).

BEGIN;

CREATE TABLE IF NOT EXISTS local_auth_credentials (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,
  username        TEXT NOT NULL,
  principal_id    TEXT NOT NULL,
  password_hash   TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'active',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_local_auth_tenant_username UNIQUE (tenant_id, username),
  CONSTRAINT chk_local_auth_username CHECK (char_length(btrim(username)) >= 1),
  CONSTRAINT chk_local_auth_principal CHECK (char_length(btrim(principal_id)) >= 1),
  CONSTRAINT chk_local_auth_hash CHECK (char_length(password_hash) >= 20),
  CONSTRAINT chk_local_auth_status CHECK (status IN ('active', 'disabled'))
);

CREATE INDEX IF NOT EXISTS idx_local_auth_principal
  ON local_auth_credentials (tenant_id, principal_id);

ALTER TABLE local_auth_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE local_auth_credentials FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS local_auth_credentials_tenant ON local_auth_credentials;
CREATE POLICY local_auth_credentials_tenant ON local_auth_credentials
  FOR ALL USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

COMMIT;
