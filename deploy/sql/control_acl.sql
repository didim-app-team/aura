-- control ACL / membership (ARCHITECTURE §1 #6 · deploy/docs/chat-identity-acl.md)
-- AuthZ only — AuthN is edge (chat-authn-edge.md). Write owner = svc-control.
-- Apply: CREATE IF NOT EXISTS. Lab wipe: control_meta_reset path may extend later.

BEGIN;

CREATE TABLE IF NOT EXISTS control_principals (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL,
  principal_id  TEXT NOT NULL,
  display_name  TEXT NOT NULL DEFAULT '',
  email         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_control_principals_tenant_principal UNIQUE (tenant_id, principal_id),
  CONSTRAINT chk_control_principals_principal CHECK (char_length(btrim(principal_id)) >= 1)
);

CREATE TABLE IF NOT EXISTS control_groups (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL,
  name          TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_control_groups_tenant_name UNIQUE (tenant_id, name),
  CONSTRAINT chk_control_groups_name CHECK (char_length(btrim(name)) >= 1)
);

CREATE TABLE IF NOT EXISTS control_group_members (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL,
  group_id      UUID NOT NULL REFERENCES control_groups(id) ON DELETE CASCADE,
  principal_id  TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_control_group_members UNIQUE (group_id, principal_id)
);

CREATE INDEX IF NOT EXISTS idx_control_group_members_principal
  ON control_group_members (tenant_id, principal_id);

-- Agent / MCP ACL rows. resource_kind: agent | mcp
-- visibility: public | group | private (agent); mcp uses grant via group_id or principal_id
CREATE TABLE IF NOT EXISTS control_source_acl (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,
  source_meta_id  UUID NOT NULL REFERENCES source_meta(id) ON DELETE CASCADE,
  resource_kind   TEXT NOT NULL,
  visibility      TEXT NOT NULL DEFAULT 'private',
  owner_principal TEXT,
  group_id        UUID REFERENCES control_groups(id) ON DELETE CASCADE,
  principal_id    TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_control_source_acl_kind CHECK (resource_kind IN ('agent', 'mcp')),
  CONSTRAINT chk_control_source_acl_vis CHECK (visibility IN ('public', 'group', 'private'))
);

CREATE INDEX IF NOT EXISTS idx_control_source_acl_source
  ON control_source_acl (tenant_id, source_meta_id);

CREATE TABLE IF NOT EXISTS control_favorites (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,
  principal_id    TEXT NOT NULL,
  source_meta_id  UUID NOT NULL REFERENCES source_meta(id) ON DELETE CASCADE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_control_favorites UNIQUE (principal_id, source_meta_id)
);

-- RLS
ALTER TABLE control_principals ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_principals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS control_principals_tenant ON control_principals;
CREATE POLICY control_principals_tenant ON control_principals
  FOR ALL USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE control_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_groups FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS control_groups_tenant ON control_groups;
CREATE POLICY control_groups_tenant ON control_groups
  FOR ALL USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE control_group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_group_members FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS control_group_members_tenant ON control_group_members;
CREATE POLICY control_group_members_tenant ON control_group_members
  FOR ALL USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE control_source_acl ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_source_acl FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS control_source_acl_tenant ON control_source_acl;
CREATE POLICY control_source_acl_tenant ON control_source_acl
  FOR ALL USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE control_favorites ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_favorites FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS control_favorites_tenant ON control_favorites;
CREATE POLICY control_favorites_tenant ON control_favorites
  FOR ALL USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

COMMIT;
