//! svc-control resolve + admin wire helpers (Phase 3).
//! Pooler SELECT SQL: [`pooler_select`] (RecordingClient) · live path [`sqlx_pooler`].

use aura_otel::mask_secrets;
use aura_tenant_tx::SET_TENANT_GUC_SQL;
use serde_json::{json, Map, Value};
use std::cell::Cell;
use std::collections::HashSet;

pub mod acl;
pub mod acl_gate;
pub mod egress_proxy;
pub mod pg_dsn;
pub mod pooler_select;
pub mod sqlx_pooler;
pub mod tool_policies;

#[cfg(test)]
mod parity_tests;

const RUNTIMES: &[&str] = &["nodejs", "python", "custom"];
const DEFAULT_RUNTIME: &str = "nodejs";
const DEFAULT_USER_SECRETS_NS: &str = "aura-mcp-secrets";

fn is_plain_object(v: &Value) -> bool {
    v.is_object()
}

pub fn normalize_runtime(v: Option<&Value>) -> String {
    v.and_then(|x| x.as_str())
        .filter(|s| RUNTIMES.contains(s))
        .unwrap_or(DEFAULT_RUNTIME)
        .to_string()
}

/// 1-depth section merge; user/overlay wins. Source/overlay are not mutated.
pub fn merge_configs(source_cfg: &Value, user_cfg: &Value) -> Value {
    let mut base: Map<String, Value> = source_cfg.as_object().cloned().unwrap_or_default();
    let Some(user) = user_cfg.as_object() else {
        return Value::Object(base);
    };
    if user.is_empty() {
        return Value::Object(base);
    }
    for (k, user_val) in user {
        match (base.get(k), user_val) {
            (Some(Value::Object(src)), Value::Object(u)) => {
                let mut merged = src.clone();
                for (uk, uv) in u {
                    merged.insert(uk.clone(), uv.clone());
                }
                base.insert(k.clone(), Value::Object(merged));
            }
            _ => {
                base.insert(k.clone(), user_val.clone());
            }
        }
    }
    Value::Object(base)
}

pub fn validate_resolve_request(req: &Value) -> Result<(), String> {
    if !is_plain_object(req) {
        return Err("request_not_object".into());
    }
    let tenant_id = req.get("tenant_id").and_then(|v| v.as_str()).unwrap_or("");
    if tenant_id.is_empty() {
        return Err("tenant_id_required".into());
    }
    let kind = req.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    if kind != "agent" && kind != "mcp" {
        return Err("kind_invalid".into());
    }
    if req.get("name").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
        return Err("name_required".into());
    }
    if req.get("version").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
        return Err("version_required".into());
    }
    if let Some(ov) = req.get("overlay_id") {
        if !ov.is_null() && !ov.is_string() {
            return Err("overlay_id_invalid".into());
        }
    }
    let principal = req.get("principal").ok_or_else(|| "principal_id_required".to_string())?;
    let pid = principal.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if pid.is_empty() {
        return Err("principal_id_required".into());
    }
    let ptenant = principal
        .get("tenant_id")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if ptenant.is_empty() {
        return Err("principal_tenant_required".into());
    }
    if ptenant != tenant_id {
        return Err("tenant_mismatch".into());
    }
    Ok(())
}

fn public_source(source: &Value) -> Value {
    let runtime = normalize_runtime(source.get("runtime"));
    json!({
        "id": source.get("id"),
        "tenant_id": source.get("tenant_id"),
        "kind": source.get("kind"),
        "name": source.get("name"),
        "version": source.get("version"),
        "entrypoint": source.get("entrypoint").cloned().unwrap_or(Value::Null),
        "function": source.get("function").cloned().unwrap_or(Value::Null),
        "bundle_uri": source.get("bundle_uri"),
        "checksum": source.get("checksum"),
        "sig_uri": source.get("sig_uri").cloned().unwrap_or(Value::Null),
        "config": source.get("config").cloned().unwrap_or_else(|| json!({})),
        "runtime": runtime,
        "status": source.get("status"),
        "ephemeral": (source.get("ephemeral").and_then(|v| v.as_bool()).unwrap_or(false)
            || source.get("ephemeral").and_then(|v| v.as_str()) == Some("t")),

        "created_at": source.get("created_at"),
    })
}

fn public_user(user: Option<&Value>) -> Value {
    let Some(user) = user else {
        return Value::Null;
    };
    let visibility = user
        .get("visibility")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("private");
    json!({
        "id": user.get("id"),
        "tenant_id": user.get("tenant_id"),
        "source_meta_id": user.get("source_meta_id"),
        "principal_id": user.get("principal_id"),
        "visibility": visibility,
        "owner_principal": user.get("owner_principal").cloned().unwrap_or(Value::Null),
        "group_id": user.get("group_id").cloned().unwrap_or(Value::Null),
        "updated_at": user.get("updated_at"),
    })
}

/// Split `user_meta_items` rows into `(cfg_overrides, secret_ref_overrides)`.
pub fn overlay_items_from_rows(rows: &[Value], namespace: &str) -> (Value, Value) {
    let ns = if namespace.trim().is_empty() {
        DEFAULT_USER_SECRETS_NS
    } else {
        namespace.trim()
    };
    let mut cfg = Map::new();
    let mut secret_refs = Map::new();
    for row in rows {
        let Some(key) = row.get("key").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
            continue;
        };
        let has_user_secret = row
            .get("user_secret_id")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.is_empty());
        if has_user_secret {
            let k8s = row
                .get("k8s_name")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("aus-missing");
            secret_refs.insert(
                key.to_string(),
                Value::String(format!("k8s:secret/{ns}/{k8s}#value")),
            );
        } else if let Some(sref) = row
            .get("secret_ref")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            secret_refs.insert(key.to_string(), Value::String(sref.to_string()));
        } else if let Some(val) = row.get("value").filter(|v| !v.is_null()) {
            cfg.insert(key.to_string(), val.clone());
        }
    }
    (Value::Object(cfg), Value::Object(secret_refs))
}

/// Build resolve RPC response without overlay items (or base bundle only).
pub fn build_resolve_response(source: &Value, user: Option<&Value>) -> Value {
    build_resolve_response_with_overlay(source, user, &[], DEFAULT_USER_SECRETS_NS)
}

/// Build resolve RPC response merging optional `user_meta` header + `user_meta_items` onto `source`.
pub fn build_resolve_response_with_overlay(
    source: &Value,
    user: Option<&Value>,
    items: &[Value],
    namespace: &str,
) -> Value {
    let status = source.get("status").and_then(|v| v.as_str()).unwrap_or("");
    if status != "active" {
        return json!({
            "type": "control.resolve.error",
            "error": "source_not_active",
        });
    }
    let src = public_source(source);
    let usr = public_user(user);
    let (cfg_overrides, secret_overrides) = if user.is_some() {
        overlay_items_from_rows(items, namespace)
    } else {
        (json!({}), json!({}))
    };
    let cfg = merge_configs(src.get("config").unwrap_or(&json!({})), &cfg_overrides);
    let base_secret_refs = source.get("secret_refs").and_then(|v| v.as_object());
    let over_secret_refs = secret_overrides.as_object();
    let secret_refs = match (base_secret_refs, over_secret_refs) {
        (None, Some(ov)) if ov.is_empty() => Value::Null,
        (None, None) => Value::Null,
        (base, ov) => {
            let mut merged = base.cloned().unwrap_or_default();
            if let Some(o) = ov {
                for (k, v) in o {
                    merged.insert(k.clone(), v.clone());
                }
            }
            Value::Object(merged)
        }
    };
    let runtime = src.get("runtime").cloned().unwrap_or_else(|| json!(DEFAULT_RUNTIME));
    let function = src.get("function").cloned().unwrap_or(Value::Null);
    let mut out = json!({
        "type": "control.resolve.done",
        "source": src,
        "user": usr,
        "cfg": cfg,
        "runtime": runtime,
        "function": function,
        "inputs": source.get("inputs").filter(|v| v.is_array()).cloned().unwrap_or(Value::Null),
        "secret_refs": secret_refs,
    });
    if let Some(obj) = out.as_object_mut() {
        obj.remove("secrets");
    }
    out
}

pub fn tenant_guc_sql() -> &'static str {
    SET_TENANT_GUC_SQL
}

/// Pooler lookup surface — production uses sqlx; local = StubPooler.
pub trait PoolerLookup {
    fn set_tenant_guc(&self, tenant_id: &str, is_local: bool) -> Result<(), String>;
    fn lookup_source(
        &self,
        tenant_id: &str,
        kind: &str,
        name: &str,
        version: &str,
    ) -> Result<Option<Value>, String>;
    fn lookup_overlay(
        &self,
        tenant_id: &str,
        source_id: &str,
        overlay_id: &str,
    ) -> Result<Option<(Value, Vec<Value>)>, String> {
        let _ = (tenant_id, source_id, overlay_id);
        Ok(None)
    }
}

#[derive(Default)]
pub struct StubPooler {
    sources: Vec<Value>,
    overlays: Vec<(Value, Vec<Value>)>,
    last_guc_local: Cell<Option<bool>>,
}

impl StubPooler {
    pub fn empty() -> Self {
        Self::default()
    }

    pub fn with_source(source: Value) -> Self {
        Self {
            sources: vec![source],
            overlays: Vec::new(),
            last_guc_local: Cell::new(None),
        }
    }

    pub fn with_sources(sources: Vec<Value>) -> Self {
        Self {
            sources,
            overlays: Vec::new(),
            last_guc_local: Cell::new(None),
        }
    }

    pub fn last_guc_is_local(&self) -> Option<bool> {
        self.last_guc_local.get()
    }
}

fn source_matches(src: &Value, kind: &str, name: &str, version: &str) -> bool {
    src.get("kind").and_then(|v| v.as_str()) == Some(kind)
        && src.get("name").and_then(|v| v.as_str()) == Some(name)
        && src.get("version").and_then(|v| v.as_str()) == Some(version)
}

impl PoolerLookup for StubPooler {
    fn set_tenant_guc(&self, tenant_id: &str, is_local: bool) -> Result<(), String> {
        if tenant_id.trim().is_empty() {
            return Err("tenant_id_required".into());
        }
        if !is_local {
            return Err("session_guc_forbidden".into());
        }
        self.last_guc_local.set(Some(true));
        Ok(())
    }

    fn lookup_source(
        &self,
        _tenant_id: &str,
        kind: &str,
        name: &str,
        version: &str,
    ) -> Result<Option<Value>, String> {
        if self.sources.is_empty() {
            return Ok(None);
        }
        if let Some(hit) = self
            .sources
            .iter()
            .find(|s| source_matches(s, kind, name, version))
        {
            return Ok(Some(hit.clone()));
        }
        if self.sources.len() == 1 {
            return Ok(Some(self.sources[0].clone()));
        }
        Ok(None)
    }

    fn lookup_overlay(
        &self,
        _tenant_id: &str,
        source_id: &str,
        overlay_id: &str,
    ) -> Result<Option<(Value, Vec<Value>)>, String> {
        Ok(self
            .overlays
            .iter()
            .find(|(ov, _)| {
                ov.get("id").and_then(|v| v.as_str()) == Some(overlay_id)
                    && ov.get("source_meta_id").and_then(|v| v.as_str()) == Some(source_id)
            })
            .cloned())
    }
}

pub fn resolve_with_pooler(
    req: &Value,
    pooler: &dyn PoolerLookup,
) -> Result<Value, String> {
    validate_resolve_request(req)?;
    let tenant_id = req.get("tenant_id").and_then(|v| v.as_str()).unwrap();
    pooler.set_tenant_guc(tenant_id, true)?;
    let kind = req.get("kind").and_then(|v| v.as_str()).unwrap();
    let name = req.get("name").and_then(|v| v.as_str()).unwrap();
    let version = req.get("version").and_then(|v| v.as_str()).unwrap();
    let principal_id = req["principal"]["id"].as_str().unwrap();

    let Some(source) = pooler.lookup_source(tenant_id, kind, name, version)? else {
        return Ok(json!({
            "type": "control.resolve.error",
            "error": "source_not_found",
        }));
    };
    let overlay_id = req
        .get("overlay_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());
    let Some(ov_id) = overlay_id else {
        return Ok(build_resolve_response(&source, None));
    };
    let source_id = source.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let Some((ov, items)) = pooler.lookup_overlay(tenant_id, source_id, ov_id)? else {
        return Ok(json!({
            "type": "control.resolve.error",
            "error": "overlay_not_found",
        }));
    };
    if !acl::overlay_allowed(principal_id, &HashSet::new(), &ov) {
        return Ok(json!({
            "type": "control.resolve.error",
            "error": "acl_denied",
        }));
    }
    Ok(build_resolve_response_with_overlay(
        &source,
        Some(&ov),
        &items,
        DEFAULT_USER_SECRETS_NS,
    ))
}

pub fn admin_list_tenants_stub() -> (u16, Value) {
    (200, json!({"tenants":[]}))
}

pub fn admin_audit_insert_shape(tenant_id: &str, actor: &str, action: &str) -> Value {
    mask_secrets(&json!({
        "tenant_id": tenant_id,
        "actor": actor,
        "action": action,
        "token": "should-mask",
    }))
}

pub fn mask_admin_payload(v: &Value) -> Value {
    mask_secrets(v)
}

pub fn admin_post_audit_stub(
    tenant_id: &str,
    actor: &str,
    action: &str,
    reason: Option<&str>,
) -> (u16, Value) {
    let mut row = admin_audit_insert_shape(tenant_id, actor, action);
    if let Some(r) = reason {
        row["reason"] = json!(r);
    }
    (
        201,
        json!({
            "ok": true,
            "row": row,
        }),
    )
}

pub fn allowed_admin_paths() -> HashSet<&'static str> {
    HashSet::from([
        "/v1/tenants",
        "/v1/sources",
        "/v1/overlays",
        "/v1/audit",
        "/v1/quotas",
        "/v1/secrets",
    ])
}
