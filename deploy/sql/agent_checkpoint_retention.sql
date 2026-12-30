-- Checkpoint retention (ticket 7dc48dcb): tenant index + participant ledger.
-- Apply after agent_checkpoints.sql. Does not change agent_checkpoints RLS policies
-- (object GC compares that policy literally). aura_agent gets no rights here.

BEGIN;

-- Tenants that have ever written a checkpoint. No RLS: the TTL job must list every tenant
-- under FORCE RLS, including tenants missing from tenant_meta.
CREATE TABLE IF NOT EXISTS agent_checkpoint_tenants (
  tenant_id UUID PRIMARY KEY
);

-- Who took part in a conversation after the checkpoint rows that named them expired.
-- No answer text or state. FORCE RLS. Used only for erase judgement and re-erase.
CREATE TABLE IF NOT EXISTS agent_checkpoint_participants (
  tenant_id     UUID NOT NULL,
  session_id    TEXT NOT NULL,
  principal_id  TEXT NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL,
  last_seen_at  TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, session_id, principal_id)
);
CREATE INDEX IF NOT EXISTS idx_agent_checkpoint_participants_seen
  ON agent_checkpoint_participants (tenant_id, last_seen_at);

ALTER TABLE agent_checkpoint_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_checkpoint_participants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS agent_checkpoint_participants_tenant_isolation ON agent_checkpoint_participants;
CREATE POLICY agent_checkpoint_participants_tenant_isolation ON agent_checkpoint_participants
  FOR ALL
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

CREATE INDEX IF NOT EXISTS idx_agent_checkpoints_tenant_created
  ON agent_checkpoints (tenant_id, created_at);

CREATE OR REPLACE FUNCTION agent_checkpoint_note_tenant() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO agent_checkpoint_tenants (tenant_id) VALUES (NEW.tenant_id)
    ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION agent_checkpoint_note_tenant() FROM PUBLIC;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                 WHERE tgrelid = 'public.agent_checkpoints'::regclass
                   AND tgname = 'agent_checkpoints_note_tenant') THEN
    CREATE TRIGGER agent_checkpoints_note_tenant
      AFTER INSERT ON agent_checkpoints
      FOR EACH ROW EXECUTE FUNCTION agent_checkpoint_note_tenant();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                 WHERE tgrelid = 'public.agent_checkpoint_participants'::regclass
                   AND tgname = 'agent_checkpoint_participants_note_tenant') THEN
    CREATE TRIGGER agent_checkpoint_participants_note_tenant
      AFTER INSERT ON agent_checkpoint_participants
      FOR EACH ROW EXECUTE FUNCTION agent_checkpoint_note_tenant();
  END IF;
END $$;

-- Existing checkpoint rows: the owner sees them only while FORCE is off. Same transaction.
ALTER TABLE agent_checkpoints NO FORCE ROW LEVEL SECURITY;
INSERT INTO agent_checkpoint_tenants (tenant_id)
  SELECT DISTINCT tenant_id FROM agent_checkpoints
  ON CONFLICT DO NOTHING;
ALTER TABLE agent_checkpoints FORCE ROW LEVEL SECURITY;

COMMIT;
