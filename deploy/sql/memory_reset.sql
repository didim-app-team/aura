-- Lab/dev wipe of svc-memory tables. Destructive — not part of apply-product.
-- Use: bash deploy/scripts/init-memory.sh (reset, then non-destructive ensure via apply-memory-ddl.sh).
-- agent_checkpoints is runtime state (agent_invoke), not wiped here.

BEGIN;

DROP TABLE IF EXISTS memory_embeddings CASCADE;
DROP TABLE IF EXISTS memory_edges CASCADE;
DROP TABLE IF EXISTS memory_nodes CASCADE;
DROP TABLE IF EXISTS memory_topic_summaries CASCADE;
DROP TABLE IF EXISTS memory_chat_messages CASCADE;
DROP TABLE IF EXISTS memory_chat_sessions CASCADE;
DROP TABLE IF EXISTS memory_audit CASCADE;
DROP TABLE IF EXISTS memory_items CASCADE;
DROP TABLE IF EXISTS memory_archive_subjects CASCADE;
DROP TABLE IF EXISTS memory_archive_files CASCADE;
DROP TABLE IF EXISTS memory_content_refs CASCADE;
DROP TABLE IF EXISTS memory_object_deletions CASCADE;
DROP TABLE IF EXISTS memory_erased_sessions CASCADE;
DROP TYPE IF EXISTS memory_type CASCADE;

COMMIT;
