-- compliance.erase: requests, time fence, counting functions (deploy/docs/compliance-erase.md).
-- Apply after memory_*, agent_checkpoints, control_* and memory_content_objects.
-- Two separate 24 h rules: a plan is valid for 24 h (erasures.js) · an approval waits 24 h (here).

BEGIN;

CREATE TABLE IF NOT EXISTS compliance_requests (
  request_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,
  scope           TEXT NOT NULL,
  principal_id    TEXT,                     -- cleared when the request ends; subject_hash stays
  subject_hash    TEXT NOT NULL,            -- sha256(request_id || ':' || principal_id or tenant_id)
  origin          TEXT NOT NULL DEFAULT 'manual',
  origin_ref      TEXT,
  status          TEXT NOT NULL DEFAULT 'planned',
  verification    TEXT,                     -- what the final count said; only when finished
  pass            INTEGER NOT NULL DEFAULT 0,
  plan            JSONB NOT NULL DEFAULT '{}',
  report          JSONB NOT NULL DEFAULT '{}',
  -- Worker state, cleared at the end.
  shared_keys     JSONB NOT NULL DEFAULT '[]',   -- files another row still used
  shared_sessions JSONB NOT NULL DEFAULT '[]',   -- conversations with other people
  progress        JSONB NOT NULL DEFAULT '{}',   -- how far each stream has been read
  requested_by    TEXT NOT NULL,
  approved_by     TEXT,
  cancelled_by    TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_at     TIMESTAMPTZ,              -- cutoff: only data from before this moment is erased
  execute_after   TIMESTAMPTZ,              -- nothing is deleted before this moment
  finished_at     TIMESTAMPTZ,
  CONSTRAINT chk_compliance_requests_scope CHECK (scope IN ('user', 'tenant')),
  CONSTRAINT chk_compliance_requests_origin CHECK (origin IN ('manual', 'user_offboarding', 'tenant_offboarding')),
  CONSTRAINT chk_compliance_requests_status
    CHECK (status IN ('planned', 'approved', 'running', 'finished', 'failed', 'cancelled')),
  CONSTRAINT chk_compliance_requests_verification
    CHECK ((status = 'finished') = (verification IS NOT NULL) AND verification IN ('clean', 'retained', 'residual')),
  CONSTRAINT chk_compliance_requests_subject
    CHECK (scope = 'tenant' OR principal_id IS NOT NULL OR status IN ('finished', 'failed', 'cancelled')),
  CONSTRAINT chk_compliance_requests_grace
    CHECK (status = 'planned' OR (approved_at IS NOT NULL AND execute_after IS NOT NULL
      AND execute_after >= approved_at + interval '24 hours'))
);
CREATE INDEX IF NOT EXISTS idx_compliance_requests_tenant ON compliance_requests (tenant_id, created_at DESC);
-- Existing rows keep every other column. CREATE TABLE IF NOT EXISTS does not drop leftovers.
ALTER TABLE compliance_requests DROP COLUMN IF EXISTS encrypted_refs;

-- One active request per subject, and a tenant request excludes every user request of that tenant.
CREATE OR REPLACE FUNCTION compliance_requests_exclusive() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status NOT IN ('approved', 'running') THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('aura:erase:' || NEW.tenant_id::text, 0));
  PERFORM 1 FROM compliance_requests r
    WHERE r.tenant_id = NEW.tenant_id AND r.request_id <> NEW.request_id AND r.status IN ('approved', 'running')
      AND (r.scope = 'tenant' OR NEW.scope = 'tenant' OR r.principal_id = NEW.principal_id);
  IF FOUND THEN
    RAISE EXCEPTION 'erasure_already_running' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER compliance_requests_exclusive BEFORE INSERT OR UPDATE OF status ON compliance_requests
  FOR EACH ROW EXECUTE FUNCTION compliance_requests_exclusive();

-- Conversations whose data from before `cutoff` was erased. New data in them is allowed.
CREATE TABLE IF NOT EXISTS memory_erased_sessions (
  tenant_id   UUID NOT NULL,
  session_id  TEXT NOT NULL,
  request_id  UUID NOT NULL,
  cutoff      TIMESTAMPTZ NOT NULL,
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

-- When the user asked, not when the row was stored: run ids are UUIDv7 issued by the Gateway, and
-- turn ids are 'turn:<run id>'. A late write of an old turn is old data. No usable id = stored time.
CREATE OR REPLACE FUNCTION memory_source_time(turn text, stored timestamptz) RETURNS timestamptz
  LANGUAGE sql IMMUTABLE AS $$
  SELECT LEAST(stored, CASE
    WHEN turn ~* '^((turn|capture):)?[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    THEN to_timestamp(('x0000' || substr(right(turn, 36), 1, 8) || substr(right(turn, 36), 10, 4))::bit(64)::bigint / 1000.0)
  END)
$$;

-- A capture must not merge turns from before and after an approval into one summary: the old half
-- is going to be erased and the new half kept.
CREATE OR REPLACE FUNCTION memory_same_erase_side(p text, topic_turn text, topic_time timestamptz, turn text)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT (memory_source_time(topic_turn, topic_time) < c.cutoff) = (memory_source_time(turn, now()) < c.cutoff)
    FROM (SELECT max(approved_at) AS cutoff FROM compliance_requests
          WHERE status IN ('approved', 'running') AND (scope = 'tenant' OR principal_id = p)) c), true)
$$;

-- Runs as the table owner, like memory_guard_content_ref: the writer may not be able to read the fence.
CREATE OR REPLACE FUNCTION memory_guard_erased_session() RETURNS trigger LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE s text; turn text;
BEGIN
  IF TG_ARGV[0] = 'props' THEN s := NEW.props ->> 'session_id'; turn := NEW.props ->> 'turn_id';
  ELSE
    s := NEW.session_id;
    IF TG_ARGV[0] = 'metadata' THEN turn := NEW.metadata ->> 'turn_id';
    ELSIF TG_ARGV[0] = 'topic' THEN turn := NEW.last_processed_turn_id;
    ELSIF TG_ARGV[0] = 'run' THEN turn := NEW.run_id;
    ELSE turn := NEW.turn_id; END IF;
  END IF;
  IF s IS NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock_shared(memory_session_lock_id(NEW.tenant_id, s));
  PERFORM 1 FROM memory_erased_sessions e WHERE e.tenant_id = NEW.tenant_id AND e.session_id = s
    AND memory_source_time(turn, NEW.created_at) < e.cutoff;
  IF FOUND THEN
    RAISE EXCEPTION 'session_erased' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION memory_guard_erased_session() FROM PUBLIC;

DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT * FROM (VALUES
    ('memory_items', 'metadata'), ('memory_topic_summaries', 'topic'), ('memory_chat_messages', 'turn'),
    ('agent_checkpoints', 'run'), ('memory_edges', 'props')) AS v(tab, kind)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger
                   WHERE tgrelid = to_regclass(t.tab) AND tgname = t.tab || '_erased_session_guard') THEN
      EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION memory_guard_erased_session(%L)',
        t.tab || '_erased_session_guard', t.tab, t.kind);
    END IF;
  END LOOP;
END $$;

-- Conversations that still hold data from before the cutoff (p IS NULL = whole tenant).
-- shared = someone else took part too; then only the subject's own rows are erased.
CREATE OR REPLACE FUNCTION compliance_erase_sessions(p text, cutoff timestamptz)
RETURNS TABLE (session_id text, shared boolean) LANGUAGE sql STABLE AS $$
  WITH part AS (
    SELECT m.session_id, m.principal_id AS who, memory_source_time(m.turn_id, m.created_at) AS t FROM memory_chat_messages m
    UNION ALL SELECT s.session_id, s.principal_id, s.updated_at FROM memory_chat_sessions s
    UNION ALL SELECT i.session_id, i.principal_id, memory_source_time(i.metadata ->> 'turn_id', i.created_at)
      FROM memory_items i WHERE i.session_id IS NOT NULL
    UNION ALL SELECT c.session_id, c.principal_id, memory_source_time(c.run_id, c.created_at) FROM agent_checkpoints c
    UNION ALL SELECT p.session_id, p.principal_id, p.last_seen_at FROM agent_checkpoint_participants p
    UNION ALL SELECT f.session_id, f.principal_id, f.updated_at FROM control_chat_feedback f WHERE f.session_id IS NOT NULL
    UNION ALL SELECT t.session_id, NULL, memory_source_time(t.last_processed_turn_id, t.updated_at) FROM memory_topic_summaries t
    UNION ALL SELECT e.props ->> 'session_id', NULL, memory_source_time(e.props ->> 'turn_id', e.created_at)
      FROM memory_edges e WHERE e.props ? 'session_id'
  ), s AS (
    SELECT part.session_id, COALESCE(bool_or(t < cutoff), false) AS old, COALESCE(bool_or(who = p), false) AS joined,
           COALESCE(bool_or(who = p AND t < cutoff), false) AS mine_old,
           p IS NOT NULL AND COALESCE(bool_or(who <> p AND who <> 'unknown'), false) AS shared
      FROM part GROUP BY part.session_id)
  SELECT s.session_id, s.shared FROM s
   WHERE CASE WHEN p IS NULL THEN old WHEN s.shared THEN mine_old ELSE joined AND old END
$$;

-- erase        = the worker's job; after a run every number must be 0
-- retained     = kept on purpose (accounts and assets are offboarding's job)
-- unverifiable = personal data may be in there, but nothing says whose
CREATE OR REPLACE FUNCTION compliance_erase_counts(p text, cutoff timestamptz) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  WITH own AS MATERIALIZED (SELECT session_id FROM compliance_erase_sessions(p, cutoff) WHERE NOT shared),
  known AS MATERIALIZED (
    SELECT session_id FROM memory_chat_sessions WHERE principal_id <> 'unknown'
    UNION SELECT session_id FROM memory_chat_messages
    UNION SELECT session_id FROM memory_items WHERE principal_id IS NOT NULL AND session_id IS NOT NULL),
  joined AS MATERIALIZED (
    SELECT session_id FROM memory_chat_sessions WHERE p IS NULL OR principal_id = p
    UNION SELECT session_id FROM memory_chat_messages WHERE p IS NULL OR principal_id = p)
  SELECT jsonb_build_object(
    'erase', jsonb_build_object(
      'sessions', (SELECT count(*) FROM own),
      'memory_items', (SELECT count(*) FROM memory_items i
        WHERE (p IS NULL OR i.principal_id = p OR i.session_id IN (SELECT session_id FROM own))
          AND memory_source_time(i.metadata ->> 'turn_id', i.created_at) < cutoff),
      -- rows in archive files; the only trace of someone who has not been here for two years
      'archived_items', CASE WHEN p IS NULL
        THEN (SELECT COALESCE(sum(f.row_count), 0)::bigint FROM memory_archive_files f WHERE f.state = 'archived')
        ELSE (SELECT COALESCE(sum(a.row_count), 0)::bigint FROM memory_archive_subjects a
          JOIN memory_archive_files f USING (tenant_id, object_key) WHERE f.state = 'archived' AND a.principal_id = p) END,
      'topic_summaries', (SELECT count(*) FROM memory_topic_summaries t WHERE t.session_id IN (SELECT session_id FROM own)
        AND memory_source_time(t.last_processed_turn_id, t.updated_at) < cutoff),
      'graph_edges', (SELECT count(*) FROM memory_edges e WHERE e.props ->> 'session_id' IN (SELECT session_id FROM own)
        AND memory_source_time(e.props ->> 'turn_id', e.created_at) < cutoff),
      'chat_messages', (SELECT count(*) FROM memory_chat_messages m WHERE (p IS NULL OR m.principal_id = p)
        AND memory_source_time(m.turn_id, m.created_at) < cutoff),
      'checkpoints', (SELECT count(*) FROM agent_checkpoints c WHERE (p IS NULL OR c.principal_id = p)
        AND memory_source_time(c.run_id, c.created_at) < cutoff)
        + (SELECT count(*) FROM agent_checkpoint_participants r WHERE (p IS NULL OR r.principal_id = p)
        AND r.last_seen_at < cutoff),
      'feedback', (SELECT count(*) FROM control_chat_feedback f WHERE (p IS NULL OR f.principal_id = p) AND f.updated_at < cutoff),
      'favorites', (SELECT count(*) FROM control_favorites f WHERE (p IS NULL OR f.principal_id = p) AND f.created_at < cutoff),
      'attachments', (SELECT count(*) FROM control_attachments a WHERE (p IS NULL OR a.principal_id = p) AND a.created_at < cutoff),
      'personal_secrets', (SELECT count(*) FROM control_user_secrets u WHERE (p IS NULL OR u.principal_id = p) AND u.updated_at < cutoff)),
    'retained', jsonb_build_object(
      'account_records', (SELECT count(*) FROM control_principals c WHERE p IS NULL OR c.principal_id = p)
        + (SELECT count(*) FROM local_auth_credentials l WHERE p IS NULL OR l.principal_id = p),
      'group_memberships', (SELECT count(*) FROM control_group_members g WHERE p IS NULL OR g.principal_id = p),
      'asset_permissions', (SELECT count(*) FROM control_source_acl a WHERE (p IS NULL AND (a.owner_principal IS NOT NULL OR a.principal_id IS NOT NULL))
        OR a.owner_principal = p OR a.principal_id = p),
      'asset_settings', (SELECT count(*) FROM user_meta u WHERE (p IS NULL AND (u.principal_id IS NOT NULL OR u.owner_principal IS NOT NULL))
        OR u.principal_id = p OR u.owner_principal = p),
      'audit_records', (SELECT count(*) FROM control_audit a WHERE (p IS NULL AND a.actor <> 'ops') OR a.actor = p OR a.resource_id = p)),
    'unverifiable', jsonb_build_object(
      -- one summary over turns from both sides of the cutoff
      'mixed_topics', (SELECT count(*) FROM memory_topic_summaries t WHERE t.session_id IN (SELECT session_id FROM joined)
        AND memory_source_time(NULL, t.created_at) < cutoff AND memory_source_time(t.last_processed_turn_id, t.updated_at) >= cutoff),
      'unowned_items', (SELECT count(*) FROM memory_items i WHERE p IS NOT NULL AND i.principal_id IS NULL AND i.created_at < cutoff
        AND (i.session_id IS NULL OR i.session_id NOT IN (SELECT session_id FROM known))),
      'unowned_topics', (SELECT count(*) FROM memory_topic_summaries t WHERE p IS NOT NULL AND t.created_at < cutoff
        AND t.session_id NOT IN (SELECT session_id FROM known)),
      'unowned_edges', (SELECT count(*) FROM memory_edges e WHERE e.created_at < cutoff AND (COALESCE(e.props ->> 'session_id', '') = ''
        OR (p IS NOT NULL AND e.props ->> 'session_id' NOT IN (SELECT session_id FROM known)))),
      -- their memory is gone (e.g. dropped by TTL), so nothing says whose they were
      'unowned_audit', (SELECT count(*) FROM memory_audit a WHERE a.created_at < cutoff
        AND NOT EXISTS (SELECT 1 FROM memory_items i WHERE i.id = a.item_id)),
      'unowned_embeddings', (SELECT count(*) FROM memory_embeddings v WHERE v.created_at < cutoff
        AND NOT EXISTS (SELECT 1 FROM memory_items i WHERE i.id = v.item_id)),
      'unowned_nodes', (SELECT count(*) FROM memory_nodes n WHERE n.created_at < cutoff AND n.item_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM memory_edges e WHERE e.source_node_id = n.id OR e.target_node_id = n.id))))
$$;

-- After a restore: who `hash` = sha256(request_id || ':' || user) names among every column that
-- compliance_erase_sessions and compliance_erase_counts read as a user id. Keep the lists together.
-- The same request's own row may still hold the id when a half-done erasure removed the rest.
CREATE OR REPLACE FUNCTION compliance_erase_subject(request uuid, hash text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT who FROM (
    SELECT principal_id AS who FROM memory_chat_sessions
    UNION SELECT principal_id FROM memory_chat_messages
    UNION SELECT principal_id FROM memory_items
    UNION SELECT principal_id FROM agent_checkpoints
    UNION SELECT principal_id FROM agent_checkpoint_participants
    UNION SELECT principal_id FROM memory_archive_subjects
    UNION SELECT principal_id FROM control_chat_feedback
    UNION SELECT principal_id FROM control_favorites
    UNION SELECT principal_id FROM control_attachments
    UNION SELECT principal_id FROM control_user_secrets
    UNION SELECT principal_id FROM control_principals
    UNION SELECT principal_id FROM local_auth_credentials
    UNION SELECT principal_id FROM control_group_members
    UNION SELECT principal_id FROM control_source_acl
    UNION SELECT owner_principal FROM control_source_acl
    UNION SELECT principal_id FROM user_meta
    UNION SELECT owner_principal FROM user_meta
    UNION SELECT actor FROM control_audit
    UNION SELECT resource_id FROM control_audit
    UNION SELECT principal_id FROM compliance_requests WHERE request_id = request
  ) s
  WHERE who <> '' AND encode(sha256(convert_to(request::text || ':' || who, 'UTF8')), 'hex') = hash
  LIMIT 1
$$;

COMMIT;
