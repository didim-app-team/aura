-- Rights of the login agent-invoke uses (role aura_agent): append and read checkpoints, nothing else.
-- Tenant code runs in that process, so this login must not own tables. deploy/docs/agent-checkpoints.md «DB 계정».
-- Run by ensure-agent-checkpoint-dsn.sh as the table owner, after the control + memory DDL and once the role
-- exists. Repeatable; fails and changes nothing when the role could do more than intended.

BEGIN;

-- PostgreSQL opens these to every login by default. The owner (platform services) keeps them.
DO $$
DECLARE f regprocedure;
BEGIN
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
  FOR f IN SELECT oid FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proowner = current_user::regrole LOOP
    EXECUTE format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC, aura_agent', f);
  END LOOP;
END $$;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON ROUTINES FROM PUBLIC;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM aura_agent;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM aura_agent;
-- The columns services/agent-invoke/{nodejs/checkpoints.js,python/checkpoints.py} use. created_at is not
-- writable: the erased-session guard trusts it. No UPDATE or DELETE: append-only.
GRANT INSERT (tenant_id, run_id, session_id, principal_id, seq, parent_id, kind, state, content_ref),
      SELECT (id, run_id, session_id, principal_id, seq, parent_id, kind, state, content_ref, created_at)
  ON agent_checkpoints TO aura_agent;

DO $$
DECLARE problem text;
BEGIN
  SELECT string_agg(p, E'\n') INTO problem FROM (
    SELECT 'aura_agent has a role attribute or membership it must not have' AS p FROM pg_roles r
      WHERE r.rolname = 'aura_agent' AND (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
        OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid))
    UNION ALL
    SELECT 'aura_agent can use ' || c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND CASE
        WHEN c.relkind = 'S' THEN has_sequence_privilege('aura_agent', c.oid, 'USAGE, SELECT, UPDATE')
        WHEN c.relkind NOT IN ('r', 'p', 'v', 'm', 'f') THEN false
        WHEN c.oid = 'public.agent_checkpoints'::regclass
          THEN has_table_privilege('aura_agent', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
        ELSE has_table_privilege('aura_agent', c.oid, 'DELETE, TRUNCATE, TRIGGER')
          OR has_any_column_privilege('aura_agent', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES') END
    UNION ALL
    SELECT 'aura_agent can create in schema ' || nspname FROM pg_namespace WHERE has_schema_privilege('aura_agent', oid, 'CREATE')
    UNION ALL
    SELECT 'aura_agent can create in the database' WHERE has_database_privilege('aura_agent', current_database(), 'CREATE, TEMPORARY')
    UNION ALL
    SELECT 'aura_agent can run as another user: ' || p.oid::regprocedure FROM pg_proc p
      WHERE p.prosecdef AND has_function_privilege('aura_agent', p.oid, 'EXECUTE')
    UNION ALL
    SELECT 'guard on agent_checkpoints needs the owner''s rights: ' || t.tgfoid::regprocedure FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE t.tgrelid = 'public.agent_checkpoints'::regclass AND NOT t.tgisinternal AND NOT p.prosecdef
  ) x;
  IF problem IS NOT NULL THEN RAISE EXCEPTION '%', problem; END IF;
END $$;

COMMIT;
