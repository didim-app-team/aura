//! svc-memory handlers — Phase 4 Rust cutover.
//! capture topic LTM: summarize→triple→[`persist`](+store/graph)→embed.
//! consolidate type-promotion CronJob **retired** (`promote` kept as library).
//! Live Pooler: [`pg_dsn`] + [`sqlx_client`]; lab without password → RecordingClient.

use aura_tenant_tx::SET_TENANT_GUC_SQL;
use serde_json::Value;

pub mod archive;
pub mod archive_file;
pub mod audit;
pub mod batch_event;
pub mod batch_payload;
pub mod capture;
pub mod chat_history;
pub mod chat_http;
pub mod checkpoint_ttl;
pub mod embed;
pub mod facts;
pub mod graph;
pub mod graph_walk;
pub mod handlers;
pub mod job_runs;
pub mod object_gc;
pub mod persist;
pub mod pg_dsn;
pub mod promote;
pub mod recall;
pub mod s3_env;
pub mod sqlx_client;
pub mod store;
pub mod summarizer;
pub mod topic_summaries;
pub mod ttl;

#[cfg(test)]
mod parity_tests;
#[cfg(test)]
mod test_env_lock;

pub const STORE_TASK: &str = "aura.tasks.memory.store";
pub const EMBED_TASK: &str = "aura.tasks.memory.embed";
pub const EMBED_DONE_EVENT: &str = "aura.events.memory.embedded";
pub const EMBED_ERROR_EVENT: &str = "aura.events.memory.embed.error";
pub const RECALL_RPC: &str = "aura.rpc.memory.recall";
pub const CONSOLIDATE_TASK: &str = "aura.tasks.memory.consolidate";
/// Library/handler id for graph write (no separate CronJob — called from extract path).
pub const GRAPH_WRITE_TASK: &str = "aura.tasks.memory.graph_write";
pub const TTL_TASK: &str = "aura.tasks.memory.ttl";
pub const TTL_DONE_EVENT: &str = "aura.events.memory.ttl.done";
pub const TTL_ERROR_EVENT: &str = "aura.events.memory.ttl.error";
pub const ARCHIVE_TASK: &str = "aura.tasks.memory.archive";
pub const ARCHIVE_DONE_EVENT: &str = "aura.events.memory.archived";
pub const ARCHIVE_ERROR_EVENT: &str = "aura.events.memory.archive.error";
pub const OBJECT_GC_TASK: &str = "aura.tasks.memory.object_gc";
pub const OBJECT_GC_DONE_EVENT: &str = "aura.events.memory.object_gc.done";
pub const OBJECT_GC_ERROR_EVENT: &str = "aura.events.memory.object_gc.error";

/// Supernode fixture contract (ARCHITECTURE §6.2.4) — hub ≫ walk caps.
pub const SUPERNODE_HUB_DEGREE: u32 = 500;
pub const SUPERNODE_DEGREE_CAP: u32 = 64;
pub const SUPERNODE_PER_HOP_LIMIT: u32 = 50;

/// Graph walk limits (ARCHITECTURE §6.2.4 · [`graph_walk::GRAPH_LIMITS`]).
pub const GRAPH_MAX_DEPTH: u32 = 2;
pub const GRAPH_PER_HOP_LIMIT: u32 = 50;
pub const GRAPH_MAX_NODES_TOTAL: u32 = 100;
pub const GRAPH_MAX_EDGES_TOTAL: u32 = 200;
pub const GRAPH_SUPERNODE_DEGREE_CAP: u32 = 64;

pub fn tenant_guc_sql() -> &'static str {
    SET_TENANT_GUC_SQL
}

/// short_term items must not be embedded.
pub fn should_skip_embed(kind: &str) -> bool {
    kind == "short_term"
}

pub fn idempotency_key(task: &str, tenant_id: &str, request_id: &str) -> String {
    format!("{task}:{tenant_id}:{request_id}")
}

pub fn store_item_kind(item: &Value) -> Option<&str> {
    item.get("kind").and_then(|v| v.as_str())
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct EmbedPlan {
    pub skip_ids: Vec<String>,
    pub embed_ids: Vec<String>,
}

pub fn embed_plan(items: &[Value]) -> EmbedPlan {
    let mut plan = EmbedPlan::default();
    for item in items {
        let id = item
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let kind = store_item_kind(item).unwrap_or("");
        if should_skip_embed(kind) {
            plan.skip_ids.push(id);
        } else {
            plan.embed_ids.push(id);
        }
    }
    plan
}

pub fn recall_request_ok(body: &Value) -> bool {
    let tenant = body.get("tenant_id").and_then(|v| v.as_str()).unwrap_or("");
    let query = body.get("query").and_then(|v| v.as_str()).unwrap_or("");
    !tenant.is_empty() && !query.is_empty()
}
