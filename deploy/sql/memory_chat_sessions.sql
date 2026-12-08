-- memory_chat_sessions — Chat History catalog (ARCHITECTURE §1 #5/#13 · chat-history-memory.md)
-- Write owner = svc-memory only. Not AG-UI verbatim transcript.

BEGIN;

CREATE TABLE IF NOT EXISTS memory_chat_sessions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,
  session_id      TEXT NOT NULL,
  principal_id    TEXT NOT NULL,
  agent_name      TEXT NOT NULL,
  agent_version   TEXT NOT NULL,
  title           TEXT NOT NULL DEFAULT '',
  summary         TEXT NOT NULL DEFAULT '',
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  hidden_at       TIMESTAMPTZ,
  CONSTRAINT uq_memory_chat_sessions UNIQUE (tenant_id, session_id),
  CONSTRAINT chk_memory_chat_sessions_session CHECK (char_length(btrim(session_id)) >= 1),
  CONSTRAINT chk_memory_chat_sessions_principal CHECK (char_length(btrim(principal_id)) >= 1)
);

CREATE INDEX IF NOT EXISTS idx_memory_chat_sessions_principal_updated
  ON memory_chat_sessions (tenant_id, principal_id, updated_at DESC)
  WHERE hidden_at IS NULL;

ALTER TABLE memory_chat_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_chat_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS memory_chat_sessions_tenant ON memory_chat_sessions;
CREATE POLICY memory_chat_sessions_tenant ON memory_chat_sessions
  FOR ALL USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

COMMIT;
