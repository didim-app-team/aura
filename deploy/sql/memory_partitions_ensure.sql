-- memory partitions ensure: monthly RANGE leaves + active embedding model_key leaf.
-- Contract: ARCHITECTURE §6 DDL · deploy/docs/memory-ttl-policy.md · deploy/docs/memory-embedding-active.md
-- Apply path: non-destructive (IF NOT EXISTS) — deploy/scripts/apply-memory-ddl.sh, after the table DDL.
-- Window: UTC month of now() −1 … +3. Re-run daily by CronJob aura-memory-partitions-cron
-- (deploy/k8s/memory-partitions); without it, inserts into memory_items short_term/episodic and
-- memory_audit fail after the window.
-- TTL DROP of old months stays with the memory-ttl CronJob; this file never drops, and it does not
-- recreate a short_term month that TTL already considers expired (upper bound + 14 days <= now).

BEGIN;

DO $$
DECLARE
  base   timestamp := date_trunc('month', now() AT TIME ZONE 'UTC');
  m      int;
  lo     timestamp;
  hi     timestamp;
  tag    text;
  parent text;
BEGIN
  FOR m IN -1..3 LOOP
    lo  := base + make_interval(months => m);
    hi  := lo + interval '1 month';
    tag := to_char(lo, 'YYYY_MM');
    FOREACH parent IN ARRAY ARRAY['memory_items_short_term', 'memory_items_episodic', 'memory_audit'] LOOP
      -- Same predicate as services/memory/src/ttl.rs (memory-ttl-policy.md); otherwise TTL would
      -- drop last month and this job would bring it back every day.
      CONTINUE WHEN parent = 'memory_items_short_term'
        AND hi + interval '14 days' <= (now() AT TIME ZONE 'UTC');
      EXECUTE format(
        'CREATE TABLE IF NOT EXISTS %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
        parent || '_' || tag, parent,
        to_char(lo, 'YYYY-MM-DD') || ' 00:00:00+00',
        to_char(hi, 'YYYY-MM-DD') || ' 00:00:00+00'
      );
    END LOOP;
  END LOOP;
END $$;

-- Active embedding pin (memory-embedding-active.md): BAAI/bge-m3 · version 1 · dims 1024.
-- Generation switch (new model_key) = ATTACH runbook in memory-embeddings-generation.md, not this file.
CREATE TABLE IF NOT EXISTS memory_embeddings_p_bge_m3_1
  PARTITION OF memory_embeddings FOR VALUES IN ('BAAI/bge-m3:1');

DO $$ BEGIN
  ALTER TABLE memory_embeddings_p_bge_m3_1
    ADD CONSTRAINT memory_embeddings_p_bge_m3_1_dims CHECK (dims = 1024);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS memory_embeddings_p_bge_m3_1_hnsw
  ON memory_embeddings_p_bge_m3_1
  USING hnsw ((embedding::halfvec(1024)) halfvec_cosine_ops);

COMMIT;
