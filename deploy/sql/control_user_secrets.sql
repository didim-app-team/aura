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

-- (principal, bundle version id, input) -> my secret or my plain value.
-- Keyed by source_meta.id: the value is tied to that version's `inputs` definition.
-- source_meta_id is a value only (platform catalog rows live in another tenant: no FK).
-- kind / source_name are kept for display and grouping, not for lookup.
CREATE TABLE IF NOT EXISTS control_input_bindings (
  tenant_id       UUID NOT NULL,
  principal_id    TEXT NOT NULL,
  source_meta_id  UUID NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'mcp',
  source_name     TEXT NOT NULL,
  input_name      TEXT NOT NULL,
  user_secret_id  UUID REFERENCES control_user_secrets (id) ON DELETE RESTRICT,
  value           JSONB,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, principal_id, source_meta_id, input_name),
  CONSTRAINT chk_control_input_bindings_kind CHECK (kind IN ('agent', 'mcp')),
  CONSTRAINT chk_control_input_bindings_one CHECK ((user_secret_id IS NULL) <> (value IS NULL))
);

-- One-time migration from the name-keyed shape (PK tenant, principal, kind, source_name, input_name).
-- Each name-keyed row is copied to every active version of that name: own tenant, or else
-- the platform `global` catalog row. Rows with no active target are dropped.
-- The apply role owns these tables but is under FORCE RLS: FORCE is lifted for the
-- migration only (cross-tenant read of source_meta / ACL) and restored before COMMIT.
ALTER TABLE control_input_bindings ADD COLUMN IF NOT EXISTS source_meta_id UUID;
DO $$
DECLARE
  pk_cols TEXT;
  forced  TEXT[];
BEGIN
  SELECT string_agg(a.attname, ',' ORDER BY k.ord) INTO pk_cols
    FROM pg_constraint c
    JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
   WHERE c.conrelid = 'control_input_bindings'::regclass AND c.contype = 'p';
  IF pk_cols IS DISTINCT FROM 'tenant_id,principal_id,source_meta_id,input_name' THEN
    SELECT array_agg(relname::text) INTO forced
      FROM pg_class
     WHERE relname IN ('source_meta', 'control_source_acl', 'control_input_bindings')
       AND relkind IN ('r', 'p') AND relforcerowsecurity;
    EXECUTE 'ALTER TABLE source_meta NO FORCE ROW LEVEL SECURITY';
    EXECUTE 'ALTER TABLE control_source_acl NO FORCE ROW LEVEL SECURITY';
    EXECUTE 'ALTER TABLE control_input_bindings NO FORCE ROW LEVEL SECURITY';
    IF pk_cols IS NOT NULL THEN
      EXECUTE 'ALTER TABLE control_input_bindings DROP CONSTRAINT '
        || quote_ident((SELECT conname FROM pg_constraint
                         WHERE conrelid = 'control_input_bindings'::regclass AND contype = 'p'));
    END IF;
    INSERT INTO control_input_bindings
      (tenant_id, principal_id, source_meta_id, kind, source_name, input_name, user_secret_id, value, updated_at)
    SELECT b.tenant_id, b.principal_id, s.id, b.kind, b.source_name, b.input_name,
           b.user_secret_id, b.value, b.updated_at
      FROM control_input_bindings b
      JOIN source_meta s
        ON s.kind = b.kind AND s.name = b.source_name AND s.status = 'active'
       AND (
             s.tenant_id = b.tenant_id
          OR (
               NOT EXISTS (SELECT 1 FROM source_meta o
                            WHERE o.tenant_id = b.tenant_id AND o.kind = b.kind
                              AND o.name = b.source_name AND o.status = 'active')
               AND EXISTS (SELECT 1 FROM control_source_acl a
                            WHERE a.source_meta_id = s.id AND a.visibility = 'global')
             )
           )
     WHERE b.source_meta_id IS NULL;
    DELETE FROM control_input_bindings WHERE source_meta_id IS NULL;
    ALTER TABLE control_input_bindings ALTER COLUMN source_meta_id SET NOT NULL;
    ALTER TABLE control_input_bindings
      ADD PRIMARY KEY (tenant_id, principal_id, source_meta_id, input_name);
    IF forced IS NOT NULL THEN
      FOR i IN 1 .. array_length(forced, 1) LOOP
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', forced[i]);
      END LOOP;
    END IF;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_control_input_bindings_secret
  ON control_input_bindings (user_secret_id) WHERE user_secret_id IS NOT NULL;

ALTER TABLE control_input_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_input_bindings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS control_input_bindings_tenant ON control_input_bindings;
CREATE POLICY control_input_bindings_tenant ON control_input_bindings
  FOR ALL USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

COMMIT;
