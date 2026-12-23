-- Tool approval policies + audit detail (deploy/docs/hitl-approval.md §3.3 · §6).
-- Writer: svc-control only (ARCHITECTURE §1 #6). Apply: non-destructive ensure (apply-control-ddl.sh), after control_meta.sql.

BEGIN;

CREATE TABLE IF NOT EXISTS control_tool_policies (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,
  server      TEXT NOT NULL,                 -- MCP bundle name
  version     TEXT,                          -- NULL = every version (a new version inherits it)
  tool        TEXT NOT NULL,                 -- '*' = every tool of the server
  mode        TEXT NOT NULL,
  risk        TEXT NOT NULL DEFAULT 'medium',
  timeout_s   INTEGER NOT NULL DEFAULT 60,
  approver    TEXT NOT NULL DEFAULT 'self',
  reason      TEXT,
  updated_by  TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_tool_policy_server CHECK (char_length(btrim(server)) >= 1),
  CONSTRAINT chk_tool_policy_version CHECK (version IS NULL OR char_length(btrim(version)) >= 1),
  CONSTRAINT chk_tool_policy_tool CHECK (char_length(btrim(tool)) >= 1),
  CONSTRAINT chk_tool_policy_mode CHECK (mode IN ('auto','required','deny')),
  CONSTRAINT chk_tool_policy_risk CHECK (risk IN ('low','medium','high','critical')),
  CONSTRAINT chk_tool_policy_approver CHECK (approver IN ('self')),
  CONSTRAINT chk_tool_policy_timeout CHECK (timeout_s BETWEEN 10 AND 600)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_control_tool_policies
  ON control_tool_policies (tenant_id, server, COALESCE(version, ''), tool);

ALTER TABLE control_tool_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_tool_policies FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS control_tool_policies_tenant ON control_tool_policies;
CREATE POLICY control_tool_policies_tenant ON control_tool_policies
  FOR ALL USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

-- Ids, hashes and grades of an approval. Never tool arguments or comment text (§6).
ALTER TABLE control_audit ADD COLUMN IF NOT EXISTS detail JSONB;

COMMIT;
