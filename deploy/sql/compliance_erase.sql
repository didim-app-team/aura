-- compliance.erase requests, session fence and the one place that defines "whose data is it"
-- (deploy/docs/compliance-erase.md). Plan (control-admin) and verdict (worker) call the same function.
-- Apply after memory_*, agent_checkpoints, control_* and memory_content_objects.

BEGIN;

CREATE TABLE IF NOT EXISTS compliance_requests (
  request_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL,
  scope          TEXT NOT NULL,
  principal_id   TEXT,                     -- cleared when the request ends; subject_hash stays
  subject_hash   TEXT NOT NULL,            -- sha256(request_id || ':' || principal_id or tenant_id)
  origin         TEXT NOT NULL DEFAULT 'manual',
  origin_ref     TEXT,
  status         TEXT NOT NULL DEFAULT 'planned',
  pass           INTEGER NOT NULL DEFAULT 0,
  plan           JSONB NOT NULL DEFAULT '{}',
  report         JSONB NOT NULL DEFAULT '{}',
  -- Worker state: files another row still used, and encrypted files whose key we cannot destroy.
  shared_keys     JSONB NOT NULL DEFAULT '[]',
  encrypted_refs  INT NOT NULL DEFAULT 0,
  requested_by   TEXT NOT NULL,
  approved_by    TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_at    TIMESTAMPTZ,              -- cutoff: only data from before this moment is erased
  finished_at    TIMESTAMPTZ,
  CONSTRAINT chk_compliance_requests_scope CHECK (scope IN ('user', 'tenant')),
  CONSTRAINT chk_compliance_requests_origin CHECK (origin IN ('manual', 'user_offboarding', 'tenant_offboarding')),
  CONSTRAINT chk_compliance_requests_status
    CHECK (status IN ('planned', 'approved', 'running', 'completed', 'partial', 'failed')),
  CONSTRAINT chk_compliance_requests_subject
    CHECK (scope = 'tenant' OR principal_id IS NOT NULL OR status IN ('completed', 'partial', 'failed'))
);
CREATE INDEX IF NOT EXISTS idx_compliance_requests_tenant ON compliance_requests (tenant_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_compliance_requests_active
  ON compliance_requests (tenant_id, scope, COALESCE(principal_id, '')) WHERE status IN ('approved', 'running');

-- Erased conversations. A capture still in flight must not write the data back.
CREATE TABLE IF NOT EXISTS memory_erased_sessions (
  tenant_id   UUID NOT NULL,
  session_id  TEXT NOT NULL,
  request_id  UUID NOT NULL,
  erased_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_memory_erased_sessions_request ON memory_erased_sessions (tenant_id, request_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['compliance_requests', 'memory_erased_sessions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL USING (tenant_id::text = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id::text = current_setting(''app.tenant_id'', true))', t || '_tenant', t);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION memory_session_lock_id(tenant uuid, session text) RETURNS bigint
  LANGUAGE sql IMMUTABLE AS $$ SELECT hashtextextended('aura:session:' || tenant::text || ':' || session, 0) $$;

CREATE OR REPLACE FUNCTION memory_guard_erased_session() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s text;
BEGIN
  IF TG_ARGV[0] = 'props' THEN s := NEW.props ->> 'session_id'; ELSE s := NEW.session_id; END IF;
  IF s IS NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock_shared(memory_session_lock_id(NEW.tenant_id, s));
  PERFORM 1 FROM memory_erased_sessions e WHERE e.tenant_id = NEW.tenant_id AND e.session_id = s;
  IF FOUND THEN
    RAISE EXCEPTION 'session_erased' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT * FROM (VALUES
    ('memory_items', 'session_id'), ('memory_topic_summaries', 'session_id'),
    ('memory_chat_sessions', 'session_id'), ('memory_chat_messages', 'session_id'),
    ('agent_checkpoints', 'session_id'), ('memory_edges', 'props')) AS v(tab, col)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger
                   WHERE tgrelid = to_regclass(t.tab) AND tgname = t.tab || '_erased_session_guard') THEN
      EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION memory_guard_erased_session(%L)',
        t.tab || '_erased_session_guard', t.tab, t.col);
    END IF;
  END LOOP;
END $$;

-- Conversations of the subject (p IS NULL = whole tenant). shared = someone else took part too.
CREATE OR REPLACE FUNCTION compliance_erase_sessions(p text, cutoff timestamptz)
RETURNS TABLE (session_id text, shared boolean) LANGUAGE sql STABLE AS $$
  WITH part AS (
    SELECT m.session_id, m.principal_id, m.created_at FROM memory_chat_messages m
    UNION ALL SELECT s.session_id, s.principal_id, s.updated_at FROM memory_chat_sessions s
    UNION ALL SELECT i.session_id, i.principal_id, i.created_at FROM memory_items i WHERE i.session_id IS NOT NULL
    UNION ALL SELECT c.session_id, c.principal_id, c.created_at FROM agent_checkpoints c
    UNION ALL SELECT f.session_id, f.principal_id, f.created_at FROM control_chat_feedback f WHERE f.session_id IS NOT NULL
    UNION ALL SELECT t.session_id, NULL, t.created_at FROM memory_topic_summaries t
    UNION ALL SELECT e.props ->> 'session_id', NULL, e.created_at FROM memory_edges e WHERE e.props ? 'session_id'
  )
  SELECT part.session_id,
         p IS NOT NULL AND COALESCE(bool_or(principal_id <> p AND principal_id <> 'unknown'), false)
    FROM part GROUP BY part.session_id
  HAVING COALESCE(bool_or((p IS NULL OR principal_id = p) AND created_at < cutoff), false)
$$;

-- erase  = what the worker deletes; after a run every number must be 0.
-- remain = personal data it does not delete. Anything above 0 means the result is `partial`.
CREATE OR REPLACE FUNCTION compliance_erase_counts(p text, cutoff timestamptz) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  WITH s AS MATERIALIZED (SELECT * FROM compliance_erase_sessions(p, cutoff)),
  own AS MATERIALIZED (SELECT session_id FROM s WHERE NOT shared),
  known AS MATERIALIZED (
    SELECT session_id FROM memory_chat_sessions WHERE principal_id <> 'unknown'
    UNION SELECT session_id FROM memory_chat_messages
    UNION SELECT session_id FROM memory_items WHERE principal_id IS NOT NULL AND session_id IS NOT NULL)
  SELECT jsonb_build_object(
    'erase', jsonb_build_object(
      'sessions', (SELECT count(*) FROM own),
      'memory_items', (SELECT count(*) FROM memory_items i WHERE i.session_id IN (SELECT session_id FROM own)
        OR ((p IS NULL OR i.principal_id = p) AND i.created_at < cutoff)),
      'topic_summaries', (SELECT count(*) FROM memory_topic_summaries t WHERE t.session_id IN (SELECT session_id FROM own)),
      'graph_edges', (SELECT count(*) FROM memory_edges e WHERE e.props ->> 'session_id' IN (SELECT session_id FROM own)),
      'chat_messages', (SELECT count(*) FROM memory_chat_messages m WHERE m.session_id IN (SELECT session_id FROM own)
        OR (m.principal_id = p AND m.created_at < cutoff)),
      'chat_sessions', (SELECT count(*) FROM memory_chat_sessions c WHERE c.session_id IN (SELECT session_id FROM own)),
      'checkpoints', (SELECT count(*) FROM agent_checkpoints c WHERE c.session_id IN (SELECT session_id FROM own)
        OR ((p IS NULL OR c.principal_id = p) AND c.created_at < cutoff)),
      'feedback', (SELECT count(*) FROM control_chat_feedback f WHERE (p IS NULL OR f.principal_id = p) AND f.created_at < cutoff),
      'favorites', (SELECT count(*) FROM control_favorites f WHERE (p IS NULL OR f.principal_id = p) AND f.created_at < cutoff),
      'attachments', (SELECT count(*) FROM control_attachments a WHERE (p IS NULL OR a.principal_id = p) AND a.created_at < cutoff),
      'personal_secrets', (SELECT count(*) FROM control_user_secrets u WHERE (p IS NULL OR u.principal_id = p) AND u.created_at < cutoff)),
    'remain', jsonb_build_object(
      -- offboarding's job, not erase's
      'account_records', (SELECT count(*) FROM control_principals c WHERE p IS NULL OR c.principal_id = p)
        + (SELECT count(*) FROM local_auth_credentials l WHERE p IS NULL OR l.principal_id = p),
      'group_memberships', (SELECT count(*) FROM control_group_members g WHERE p IS NULL OR g.principal_id = p),
      'asset_permissions', (SELECT count(*) FROM control_source_acl a WHERE (p IS NULL AND (a.owner_principal IS NOT NULL OR a.principal_id IS NOT NULL))
        OR a.owner_principal = p OR a.principal_id = p),
      'asset_settings', (SELECT count(*) FROM user_meta u WHERE (p IS NULL AND (u.principal_id IS NOT NULL OR u.owner_principal IS NOT NULL))
        OR u.principal_id = p OR u.owner_principal = p),
      'audit_records', (SELECT count(*) FROM control_audit a WHERE (p IS NULL AND a.actor <> 'ops') OR a.actor = p OR a.resource_id = p),
      -- cannot be told whose it is
      'shared_sessions', (SELECT count(*) FROM s WHERE shared),
      'unowned_items', (SELECT count(*) FROM memory_items i WHERE p IS NOT NULL AND i.principal_id IS NULL
        AND (i.session_id IS NULL OR i.session_id NOT IN (SELECT session_id FROM known))),
      'unowned_topics', (SELECT count(*) FROM memory_topic_summaries t WHERE p IS NOT NULL
        AND t.session_id NOT IN (SELECT session_id FROM known)),
      'unowned_edges', (SELECT count(*) FROM memory_edges e WHERE COALESCE(e.props ->> 'session_id', '') = ''
        OR (p IS NOT NULL AND e.props ->> 'session_id' NOT IN (SELECT session_id FROM known))),
      -- their memory is gone (e.g. dropped by TTL), so nothing says whose they were
      'unowned_audit', (SELECT count(*) FROM memory_audit a WHERE a.created_at < cutoff
        AND NOT EXISTS (SELECT 1 FROM memory_items i WHERE i.id = a.item_id)),
      'unowned_embeddings', (SELECT count(*) FROM memory_embeddings v
        WHERE NOT EXISTS (SELECT 1 FROM memory_items i WHERE i.id = v.item_id)),
      'unowned_nodes', (SELECT count(*) FROM memory_nodes n WHERE n.item_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM memory_edges e WHERE e.source_node_id = n.id OR e.target_node_id = n.id))))
$$;

COMMIT;
