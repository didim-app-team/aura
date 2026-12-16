-- memory_chat_messages — Chat History verbatim user/assistant text (ARCHITECTURE §1 #13 · chat-history-memory.md)
-- Write owner = svc-memory only (capture TX). Not an AG-UI event log: text + reduced turn parts only.

BEGIN;

CREATE TABLE IF NOT EXISTS memory_chat_messages (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,
  session_id      TEXT NOT NULL,
  principal_id    TEXT NOT NULL,
  turn_id         TEXT NOT NULL,
  idx             INTEGER NOT NULL,
  role            TEXT NOT NULL,
  content         TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_memory_chat_messages_turn UNIQUE (tenant_id, session_id, turn_id, idx),
  CONSTRAINT chk_memory_chat_messages_role CHECK (role IN ('user', 'assistant')),
  CONSTRAINT chk_memory_chat_messages_session CHECK (char_length(btrim(session_id)) >= 1),
  CONSTRAINT chk_memory_chat_messages_idx CHECK (idx >= 0)
);

-- Turn parts (text · tool-call · a2ui) for faithful restore — chat-history-memory.md «조각».
ALTER TABLE memory_chat_messages ADD COLUMN IF NOT EXISTS parts JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_memory_chat_messages_session_created
  ON memory_chat_messages (tenant_id, session_id, created_at, idx);

ALTER TABLE memory_chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_chat_messages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS memory_chat_messages_tenant ON memory_chat_messages;
CREATE POLICY memory_chat_messages_tenant ON memory_chat_messages
  FOR ALL USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

COMMIT;
