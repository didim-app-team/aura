-- memory_topic_summaries: session topic routing / cursor SoR (not a memory_type)
-- Contract: ARCHITECTURE §1 #5 · §5 · deploy/docs/memory-capture-topic-ltm.md
-- Inject SoR remains memory_items (+ graph walk). This table is routing state only.

BEGIN;

CREATE TABLE IF NOT EXISTS memory_topic_summaries (
  topic_id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL,
  session_id             TEXT NOT NULL,
  topic_title            TEXT NOT NULL,
  summary_text           TEXT NOT NULL DEFAULT '',
  turn_count             INT NOT NULL DEFAULT 0,
  last_processed_turn_id TEXT,
  episodic_item_id       UUID,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_memory_topic_summaries_session
  ON memory_topic_summaries (tenant_id, session_id, updated_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_topic_summaries_session_title
  ON memory_topic_summaries (tenant_id, session_id, topic_title);

ALTER TABLE memory_topic_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_topic_summaries FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS memory_topic_summaries_tenant_isolation ON memory_topic_summaries;
CREATE POLICY memory_topic_summaries_tenant_isolation ON memory_topic_summaries
  FOR ALL
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

COMMIT;
