-- Latest static scan of each bundle version (deploy/docs/bundle-static-scan.md).
-- findings/skipped hold rule, file and line only — never bundle text or key values.
-- Writer: svc-control only (ARCHITECTURE §1 #6). Apply: non-destructive ensure (apply-control-ddl.sh), after control_meta.sql.

BEGIN;

CREATE TABLE IF NOT EXISTS control_bundle_scans (
  source_meta_id UUID PRIMARY KEY REFERENCES source_meta (id) ON DELETE CASCADE,
  tenant_id      UUID NOT NULL,
  status         TEXT NOT NULL,                      -- failed/incomplete = could not be checked (fully), not a pass
  error          TEXT,
  files          INTEGER NOT NULL DEFAULT 0,
  findings       JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{rule, file, line, detail}]
  skipped        JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{file, reason}]
  rules_version  INTEGER NOT NULL,
  scanned_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_bundle_scan_status CHECK (status IN ('done', 'incomplete', 'failed')),
  CONSTRAINT chk_bundle_scan_error CHECK ((status = 'done') = (error IS NULL)),
  CONSTRAINT chk_bundle_scan_shape CHECK (jsonb_typeof(findings) = 'array' AND jsonb_typeof(skipped) = 'array')
);

CREATE INDEX IF NOT EXISTS idx_control_bundle_scans_tenant ON control_bundle_scans (tenant_id);

ALTER TABLE control_bundle_scans ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_bundle_scans FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS control_bundle_scans_tenant ON control_bundle_scans;
CREATE POLICY control_bundle_scans_tenant ON control_bundle_scans
  FOR ALL USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

COMMIT;
