-- Chat message feedback 👍/👎 SoR (deploy/docs/chat-feedback.md).
-- Apply: CREATE IF NOT EXISTS. Lab wipe: extend control_meta_reset later if needed.

BEGIN;

CREATE TABLE IF NOT EXISTS control_chat_feedback (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,
  principal_id    TEXT NOT NULL,
  session_id      TEXT NOT NULL,
  message_id      TEXT NOT NULL,
  run_id          TEXT,
  agent_name      TEXT,
  agent_version   TEXT,
  rating          TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_control_chat_feedback UNIQUE (tenant_id, principal_id, message_id),
  CONSTRAINT chk_control_chat_feedback_rating CHECK (rating IN ('up', 'down')),
  CONSTRAINT chk_control_chat_feedback_principal CHECK (char_length(btrim(principal_id)) >= 1),
  CONSTRAINT chk_control_chat_feedback_message CHECK (char_length(btrim(message_id)) >= 1),
  CONSTRAINT chk_control_chat_feedback_session CHECK (char_length(btrim(session_id)) >= 1)
);

CREATE INDEX IF NOT EXISTS idx_control_chat_feedback_session
  ON control_chat_feedback (tenant_id, session_id, created_at DESC);

ALTER TABLE control_chat_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_chat_feedback FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS control_chat_feedback_tenant ON control_chat_feedback;
CREATE POLICY control_chat_feedback_tenant ON control_chat_feedback
  FOR ALL USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

COMMIT;
