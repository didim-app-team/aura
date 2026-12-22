-- Chat attachment upload ledger: who uploaded which refs/ object (deploy/docs/chat-attachments.md).
-- Written by control-admin at presign, before the upload URL is handed out. It answers "whose object
-- is this" for compliance.erase; it is not proof that the object exists (never uploaded, or already
-- removed by object GC). No file name: it can be personal data and nothing needs it.
-- Apply: CREATE IF NOT EXISTS, before the control-admin image that writes it.

BEGIN;

CREATE TABLE IF NOT EXISTS control_attachments (
  tenant_id       UUID NOT NULL,
  object_key      TEXT NOT NULL,
  principal_id    TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, object_key),
  CONSTRAINT chk_control_attachments_principal CHECK (char_length(btrim(principal_id)) >= 1),
  CONSTRAINT chk_control_attachments_key
    CHECK (starts_with(object_key, 'tenants/' || tenant_id::text || '/refs/'))
);

CREATE INDEX IF NOT EXISTS idx_control_attachments_principal
  ON control_attachments (tenant_id, principal_id);

ALTER TABLE control_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_attachments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS control_attachments_tenant ON control_attachments;
CREATE POLICY control_attachments_tenant ON control_attachments
  FOR ALL USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

COMMIT;
