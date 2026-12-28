-- Job history + event outbox (deploy/docs/memory-batch-cronjobs.md). Writers: memory batch, compliance-erase.
-- A row exists before the work starts; result and event body are stored together, so an event that
-- could not be published is sent by a later run instead of being lost.
-- A pending `compliance.reerase` row keeps a restored installation closed (deploy/scripts/restore-gate.sh).
-- Not a tenant table (one TTL run covers every tenant), hence no RLS: never store personal data here.

BEGIN;

CREATE TABLE IF NOT EXISTS job_runs (
  run_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job            TEXT NOT NULL,
  state          TEXT NOT NULL,
  ref            JSONB NOT NULL DEFAULT '{}',   -- queued jobs: {tenant_id, request_id}
  attempts       INTEGER NOT NULL DEFAULT 0,
  not_before     TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_until    TIMESTAMPTZ,
  lease_token    UUID,                          -- changes with every claim: a worker that lost its lease cannot write
  started_at     TIMESTAMPTZ,
  finished_at    TIMESTAMPTZ,
  report         JSONB NOT NULL DEFAULT '{}',
  event_subject  TEXT,
  event_body     JSONB,
  published_at   TIMESTAMPTZ,
  CONSTRAINT chk_job_runs_state CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'cancelled'))
);
CREATE INDEX IF NOT EXISTS idx_job_runs_open ON job_runs (job, not_before) WHERE state IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS idx_job_runs_unpublished ON job_runs (finished_at)
  WHERE event_subject IS NOT NULL AND published_at IS NULL;

COMMIT;
