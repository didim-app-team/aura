//! Domain handlers — store/embed/promote/graph use real SQL via open_pg_client
//! (sqlx Pooler when `AURA_DATABASE_PASSWORD` set; else RecordingClient lab).

use crate::{
    archive::run_archive,
    embed::{embed_items, ActivePin},
    graph::apply_entity_extraction,
    object_gc,
    promote::{promote_once, PromoteWriteError},
    s3_env::s3_env_from_env,
    sqlx_client::{open_pg_client, OpenClient, SqlxClient},
    store::{store_items, StoreError, StoreItem},
    ttl::run_ttl,
    ARCHIVE_TASK, CONSOLIDATE_TASK, GRAPH_WRITE_TASK, OBJECT_GC_TASK, TTL_TASK,
};
use aura_s3::S3Client;
use chrono::{DateTime, Utc};
use serde_json::{json, Value};

fn tenant_id(v: &Value) -> &str {
    v.get("tenant_id").and_then(|x| x.as_str()).unwrap_or("")
}

fn req_id(v: &Value) -> &str {
    v.get("id").and_then(|x| x.as_str()).unwrap_or("")
}

fn parse(raw: &[u8]) -> Result<Value, String> {
    if raw.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(raw).map_err(|e| format!("invalid_json:{e}"))
}

/// store module boundary (capture calls this; standalone store Deployment retired).
/// Builds memory_items UPSERT under withTenantTx (sqlx Pooler or RecordingClient).
pub fn handle_store_request(raw: &[u8]) -> Result<(u16, String), String> {
    let v = parse(raw)?;
    let tenant = tenant_id(&v);
    if tenant.is_empty() {
        return Ok((
            400,
            json!({"type":"memory.stored.error","error":"tenant_id_required"}).to_string(),
        ));
    }
    let event_id = req_id(&v);
    let envelope_ref = v.get("content_ref").cloned().filter(|x| !x.is_null());
    let mut raw_items = v
        .pointer("/payload/items")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    if raw_items.is_empty() {
        // single-item envelope: payload fields + optional top-level content_ref
        let mut one = v.get("payload").cloned().unwrap_or(json!({}));
        if let Some(obj) = one.as_object_mut() {
            if !obj.contains_key("id") && !event_id.is_empty() {
                obj.insert("id".into(), json!(event_id));
            }
            if !obj.contains_key("content_ref") {
                if let Some(r) = envelope_ref.clone() {
                    obj.insert("content_ref".into(), r);
                }
            }
        }
        raw_items.push(one);
    }
    let mut items = Vec::new();
    for it in &raw_items {
        match StoreItem::from_value(it, Some(event_id).filter(|s| !s.is_empty())) {
            Ok(mut item) => {
                if item.content_ref.is_none() {
                    item.content_ref = envelope_ref.clone();
                }
                if item.source_event_id.is_none() && !event_id.is_empty() {
                    item.source_event_id = Some(event_id.to_string());
                }
                items.push(item);
            }
            Err(e) => {
                return Ok((
                    e.status(),
                    json!({
                        "type": "memory.stored.error",
                        "error": e.code(),
                        "id": event_id,
                        "tenant_id": tenant
                    })
                    .to_string(),
                ));
            }
        }
    }
    let mut client = match open_pg_client() {
        Ok(c) => c,
        Err(e) => {
            return Ok((
                e.status(),
                json!({
                    "type": "memory.stored.error",
                    "error": e.code(),
                    "id": event_id,
                    "tenant_id": tenant
                })
                .to_string(),
            ));
        }
    };
    match store_items(&mut client, tenant, &items) {
        Ok(stored) => Ok((
            200,
            json!({
                "type": "memory.stored",
                "id": event_id,
                "tenant_id": tenant,
                "payload": {
                    "status": "accepted",
                    "count": stored.len(),
                    "items": stored
                }
            })
            .to_string(),
        )),
        Err(e) => Ok((
            e.status(),
            json!({
                "type": "memory.stored.error",
                "error": e.code(),
                "id": event_id,
                "tenant_id": tenant
            })
            .to_string(),
        )),
    }
}

/// embed module boundary — Gateway vector (`embedding[]`) → memory_embeddings UPSERT.
/// Live Gateway HTTP = follow-up; Pooler via open_pg_client.
pub fn handle_embed_request(raw: &[u8]) -> Result<(u16, String), String> {
    let v = parse(raw)?;
    let tenant = tenant_id(&v);
    if tenant.is_empty() {
        return Ok((
            400,
            json!({"type":"memory.embedded.error","error":"tenant_id_required"}).to_string(),
        ));
    }
    let event_id = req_id(&v);
    let has_items_key = v.pointer("/payload/items").and_then(|x| x.as_array()).is_some();
    let mut raw_items = v
        .pointer("/payload/items")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    if raw_items.is_empty() && !has_items_key {
        // single-item envelope (legacy MQT shape)
        let mut one = v.get("payload").cloned().unwrap_or(json!({}));
        if let Some(obj) = one.as_object_mut() {
            if !obj.contains_key("id") && !event_id.is_empty() {
                obj.insert("id".into(), json!(event_id));
            }
            if !obj.contains_key("item_id") {
                if let Some(iid) = v.pointer("/payload/item_id").and_then(|x| x.as_str()) {
                    obj.insert("item_id".into(), json!(iid));
                } else if !event_id.is_empty() {
                    obj.insert("item_id".into(), json!(event_id));
                }
            }
        }
        // empty payload with no memory_type → treat as empty batch
        let has_type = one
            .get("memory_type")
            .or_else(|| one.get("kind"))
            .and_then(|x| x.as_str())
            .map(|s| !s.is_empty())
            .unwrap_or(false);
        if has_type {
            raw_items.push(one);
        }
    }
    let pin = ActivePin::from_env();
    let mut client = match open_pg_client() {
        Ok(c) => c,
        Err(e) => {
            return Ok((
                e.status(),
                json!({
                    "type": "memory.embedded.error",
                    "error": e.code(),
                    "id": event_id,
                    "tenant_id": tenant
                })
                .to_string(),
            ));
        }
    };
    match embed_items(
        &mut client,
        tenant,
        &raw_items,
        &pin,
        Some(event_id).filter(|s| !s.is_empty()),
    ) {
        Ok(results) => {
            let all_skip = !results.is_empty()
                && results.iter().all(|r| {
                    r.get("status").and_then(|s| s.as_str()) == Some("skipped_short_term")
                });
            let status = if all_skip {
                "skipped_short_term"
            } else {
                "accepted"
            };
            Ok((
                200,
                json!({
                    "type": "memory.embedded",
                    "id": event_id,
                    "tenant_id": tenant,
                    "payload": {
                        "status": status,
                        "model_key": pin.model_key,
                        "dims": pin.dims,
                        "count": results.len(),
                        "items": results
                    }
                })
                .to_string(),
            ))
        }
        Err(e) => Ok((
            e.status(),
            json!({
                "type": "memory.embedded.error",
                "error": e.code(),
                "id": event_id,
                "tenant_id": tenant
            })
            .to_string(),
        )),
    }
}

pub fn handle_recall_request(raw: &[u8]) -> Result<(u16, String), String> {
    let v = parse(raw)?;
    let id = req_id(&v);
    let params = match crate::recall::parse_recall_params(&v) {
        Ok(p) => p,
        Err(code) => {
            return Ok((
                400,
                json!({
                    "type": "memory.recall.error",
                    "ok": false,
                    "error": code,
                    "subject": "aura.rpc.memory.recall"
                })
                .to_string(),
            ));
        }
    };
    let tenant = params.tenant_id.as_str();
    match crate::recall::recall_items_or_stub(&params.as_request()) {
        Ok((items, status)) => Ok((
            200,
            json!({
                "type": "memory.recall.done",
                "id": id,
                "tenant_id": tenant,
                "payload": {
                    "mode": "hybrid_rrf",
                    "items": items,
                    "status": status
                }
            })
            .to_string(),
        )),
        Err(e) => Ok((
            e.status(),
            json!({
                "type": "memory.recall.error",
                "id": id,
                "tenant_id": tenant,
                "error": e.code()
            })
            .to_string(),
        )),
    }
}

/// Graph write: entity extract → memory_nodes/edges INSERT (+ optional expire).
pub fn handle_graph_write_request(raw: &[u8]) -> Result<(u16, String), String> {
    let v = parse(raw)?;
    let tenant = tenant_id(&v);
    let id = req_id(&v);
    if tenant.is_empty() {
        return Ok((
            400,
            json!({"type":"memory.graph_write.error","error":"tenant_id_required"}).to_string(),
        ));
    }
    let payload = v.get("payload").cloned().unwrap_or_else(|| v.clone());
    let mut client = match open_pg_client() {
        Ok(c) => c,
        Err(e) => {
            return Ok((
                e.status(),
                json!({
                    "type": "memory.graph_write.error",
                    "id": id,
                    "tenant_id": tenant,
                    "error": e.code()
                })
                .to_string(),
            ));
        }
    };
    match apply_entity_extraction(&mut client, tenant, &payload) {
        Ok(result) => Ok((
            200,
            json!({
                "type": "memory.graph_write.done",
                "id": id,
                "tenant_id": tenant,
                "payload": {
                    "task": GRAPH_WRITE_TASK,
                    "status": result.get("status").cloned().unwrap_or(json!("accepted")),
                    "nodes": result.get("nodes").cloned().unwrap_or(json!([])),
                    "edges": result.get("edges").cloned().unwrap_or(json!([])),
                    "expired": result.get("expired").cloned().unwrap_or(json!([]))
                }
            })
            .to_string(),
        )),
        Err(e) => Ok((
            e.status(),
            json!({
                "type": "memory.graph_write.error",
                "id": id,
                "tenant_id": tenant,
                "error": e.code()
            })
            .to_string(),
        )),
    }
}

pub fn handle_consolidate_request(raw: &[u8]) -> Result<(u16, String), String> {
    let v = parse(raw)?;
    let tenant = tenant_id(&v);
    let id = req_id(&v);
    if tenant.is_empty() || id.is_empty() {
        return Ok((
            400,
            json!({"type":"memory.consolidate.error","error":"tenant_id_and_id_required"}).to_string(),
        ));
    }
    let payload = v.get("payload").cloned().unwrap_or(json!({}));
    let mut client = match open_pg_client() {
        Ok(c) => c,
        Err(e) => {
            return Ok((
                e.status(),
                json!({
                    "type": "memory.consolidate.error",
                    "id": id,
                    "tenant_id": tenant,
                    "error": e.code()
                })
                .to_string(),
            ));
        }
    };
    match promote_once(&mut client, tenant, &payload) {
        Ok(result) => Ok((
            200,
            json!({
                "type": "memory.consolidated",
                "id": id,
                "tenant_id": tenant,
                "payload": {
                    "task": CONSOLIDATE_TASK,
                    "status": result.get("status").cloned().unwrap_or(json!("accepted")),
                    "plan": result.get("plan").cloned().unwrap_or(json!({})),
                    "soft_closed": result.get("soft_closed").cloned().unwrap_or(Value::Null),
                    "promoted": result.get("promoted").cloned().unwrap_or(Value::Null)
                }
            })
            .to_string(),
        )),
        // Missing source = idempotent noop so CronJob does not BackoffLimitExceeded.
        Err(PromoteWriteError::SourceNotFound) => Ok((
            200,
            json!({
                "type": "memory.consolidated",
                "id": id,
                "tenant_id": tenant,
                "payload": {
                    "task": CONSOLIDATE_TASK,
                    "status": "noop",
                    "reason": "source_not_found"
                }
            })
            .to_string(),
        )),
        Err(e) => {
            let code = e.plan_code().unwrap_or_else(|| e.code());
            let mut body = json!({
                "type": "memory.consolidate.error",
                "id": id,
                "tenant_id": tenant,
                "error": code
            });
            if let PromoteWriteError::QueryFailed(ref detail) = e {
                body["detail"] = json!(detail);
            }
            Ok((e.status(), body.to_string()))
        }
    }
}

/// Shared shape of the batch jobs: `payload.{now,dry_run}` in, one reply envelope out.
struct BatchCall {
    task: &'static str,
    kind: &'static str,
    id: String,
    tenant_id: String,
    now: DateTime<Utc>,
    dry_run: bool,
    /// `job_runs` row of this run.
    run_id: Option<String>,
}

type HandlerReply = Result<(u16, String), String>;

impl BatchCall {
    fn new(task: &'static str, kind: &'static str, v: &Value) -> Result<Self, HandlerReply> {
        let mut call = Self {
            task,
            kind,
            id: req_id(v).to_string(),
            tenant_id: tenant_id(v).to_string(),
            now: Utc::now(),
            dry_run: false,
            run_id: v.pointer("/payload/run_id").and_then(Value::as_str).map(str::to_string),
        };
        // Absent means a real run; anything present must be a real boolean.
        match v.pointer("/payload/dry_run") {
            None if v.get("payload").is_none_or(Value::is_object) => {}
            Some(Value::Bool(b)) => call.dry_run = *b,
            _ => return Err(call.error(400, "dry_run_invalid", json!({}))),
        }
        if let Some(s) = v.pointer("/payload/now").and_then(Value::as_str) {
            match DateTime::parse_from_rfc3339(s) {
                Ok(t) => call.now = t.with_timezone(&Utc),
                Err(_) => return Err(call.error(400, "now_invalid", json!({}))),
            }
        }
        Ok(call)
    }

    fn reply(&self, status: u16, outcome: &str, mut payload: Value) -> HandlerReply {
        payload["task"] = json!(self.task);
        Ok((
            status,
            json!({
                "type": format!("{}.{outcome}", self.kind),
                "id": self.id,
                "tenant_id": self.tenant_id,
                "payload": payload
            })
            .to_string(),
        ))
    }

    fn error(&self, status: u16, code: &str, mut payload: Value) -> HandlerReply {
        payload["error"] = json!(code);
        self.reply(status, "error", payload)
    }

    fn store_error(&self, e: StoreError) -> HandlerReply {
        self.error(e.status(), e.code(), json!({"detail": e.to_string()}))
    }

    /// A batch job that cannot reach PG must not look successful.
    fn open_live_pg(&self) -> Result<SqlxClient, HandlerReply> {
        match open_pg_client() {
            Ok(OpenClient::Live(c)) => Ok(c),
            Ok(OpenClient::Lab(_)) => Err(self.error(503, "database_not_configured", json!({}))),
            Err(e) => Err(self.store_error(e)),
        }
    }
}

/// Drop expired monthly partitions. Any partition that failed to drop → 500 with the full report.
pub fn handle_ttl_request(raw: &[u8]) -> Result<(u16, String), String> {
    let v = parse(raw)?;
    let call = match BatchCall::new(TTL_TASK, "memory.ttl", &v) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let mut pg = match call.open_live_pg() {
        Ok(c) => c,
        Err(r) => return r,
    };
    match run_ttl(&mut pg, call.now, call.dry_run, call.run_id.as_deref()) {
        Ok(r) if r.failed.is_empty() => call.reply(200, "done", r.to_json()),
        Ok(r) => call.error(500, "partition_drop_failed", r.to_json()),
        Err(e) => call.store_error(e),
    }
}

fn s3_client() -> Option<S3Client> {
    let env = s3_env_from_env()?;
    Some(S3Client::new(
        &env.endpoint,
        &env.region,
        &env.access_key_id,
        &env.secret_access_key,
        object_gc::BUCKET,
    ))
}

/// Move cold `episodic` months to Parquet files. Any month that could not be moved → 500 with the
/// full report; its rows are still in PG.
pub fn handle_archive_request(raw: &[u8]) -> Result<(u16, String), String> {
    let v = parse(raw)?;
    let call = match BatchCall::new(ARCHIVE_TASK, "memory.archive", &v) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let Some(s3) = s3_client() else {
        return call.error(503, "object_store_not_configured", json!({}));
    };
    let mut pg = match call.open_live_pg() {
        Ok(c) => c,
        Err(r) => return r,
    };
    match run_archive(&mut pg, &s3, call.now, call.dry_run, call.run_id.as_deref()) {
        Ok(r) if r.failed.is_empty() => {
            BatchCall { kind: "memory", ..call }.reply(200, "archived", r.to_json())
        }
        Ok(r) => call.error(500, "partition_archive_failed", r.to_json()),
        Err(e) => call.store_error(e),
    }
}

/// Delete expired, unreferenced `refs/` objects of every tenant. Any failure → 500 with counts.
pub fn handle_object_gc_request(raw: &[u8]) -> Result<(u16, String), String> {
    let v = parse(raw)?;
    let call = match BatchCall::new(OBJECT_GC_TASK, "memory.object_gc", &v) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let Some(s3) = s3_client() else {
        return call.error(503, "object_store_not_configured", json!({}));
    };
    let mut pg = match call.open_live_pg() {
        Ok(c) => c,
        Err(r) => return r,
    };
    match object_gc::run_object_gc(&mut pg, &s3, call.now, call.dry_run) {
        Ok(r) => {
            // The event carries counts only; the job log is where individual keys are recorded.
            let verb = if call.dry_run { "would delete" } else { "deleted" };
            for key in r.tenants.iter().flat_map(|t| &t.deleted) {
                eprintln!("object_gc {verb} {key}");
            }
            if r.failed() {
                call.error(500, "object_gc_failed", r.to_json())
            } else {
                call.reply(200, "done", r.to_json())
            }
        }
        Err(e) => call.error(502, "object_store_failed", json!({"detail": e.to_string()})),
    }
}
