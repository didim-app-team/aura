//! Tool approval witness (deploy/docs/hitl-approval.md §4.3 · §5).
//!
//! The Gateway saw both what the user was shown and what the user answered, so it signs.
//! `mcp_invoke` verifies with the public key; it never holds the private one.
//! Shared vectors with the Node/Python verifiers: `testdata/hitl-approval.cases.json`.

use crate::{GatewayError, RunRegistry, Principal};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use ring::digest::{digest, SHA256};
use ring::signature::{Ed25519KeyPair, KeyPair};
use serde_json::{json, Map, Value};
use uuid::Uuid;

pub const EVENT_HITL_DECIDED: &str = "aura.events.agent.hitl.decided";
/// Admin Evaluations Job principal (hitl-approval.md §4.5).
pub const EVAL_PRINCIPAL_ID: &str = "aura-eval";
/// Longest life of a proof. The agent calls the tool right after the decision.
pub const APPROVAL_TTL_S: i64 = 120;
pub const MAX_ARGS_BYTES: usize = 64 * 1024;
pub const MAX_COMMENT_CHARS: usize = 2000;

/// RFC 8785 canonical JSON. `Err` = a number that a JSON reader using doubles would change, so the
/// value on the user's screen and the value executed could differ.
pub fn jcs(v: &Value) -> Result<String, &'static str> {
    let mut out = String::new();
    write_jcs(v, &mut out)?;
    Ok(out)
}

fn write_jcs(v: &Value, out: &mut String) -> Result<(), &'static str> {
    match v {
        Value::Number(n) => {
            let s = es_number(n.as_f64().ok_or("number_not_representable")?);
            if !n.is_f64() && s != n.to_string() {
                return Err("number_not_representable");
            }
            out.push_str(&s);
        }
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_jcs(item, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(k.clone()).to_string());
                out.push(':');
                write_jcs(&map[k], out)?;
            }
            out.push('}');
        }
        other => out.push_str(&other.to_string()),
    }
    Ok(())
}

/// ECMAScript `Number.prototype.toString`.
fn es_number(f: f64) -> String {
    if f == 0.0 {
        return "0".into();
    }
    // Shortest round-trip digits as `d.ddde±x`.
    let sci = format!("{:e}", f.abs());
    let (mantissa, exp) = sci.split_once('e').expect("LowerExp always has an exponent");
    let digits = mantissa.replace('.', "");
    let k = digits.len() as i32;
    let n = exp.parse::<i32>().expect("LowerExp exponent is an integer") + 1;
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat(-n as usize))
    } else {
        let e = n - 1;
        let sign = if e < 0 { '-' } else { '+' };
        let frac = if k > 1 { format!(".{}", &digits[1..]) } else { String::new() };
        format!("{}{frac}e{sign}{}", &digits[..1], e.abs())
    };
    if f < 0.0 {
        format!("-{body}")
    } else {
        body
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn args_sha256(args: &Value) -> Result<String, &'static str> {
    Ok(hex(digest(&SHA256, jcs(args)?.as_bytes()).as_ref()))
}

/// Holds the Ed25519 private key. The key id is derived from the public key, so nothing else has to
/// be configured, and verifiers can hold an old and a new key during rotation.
pub struct ApprovalSigner {
    key: Ed25519KeyPair,
    kid: String,
}

impl ApprovalSigner {
    fn new(key: Ed25519KeyPair) -> Self {
        let kid = hex(&digest(&SHA256, key.public_key().as_ref()).as_ref()[..8]);
        Self { key, kid }
    }

    /// PKCS#8 PEM, as written by `openssl genpkey -algorithm ed25519`.
    pub fn from_pem(pem: &str) -> Result<Self, String> {
        let body: String = pem.lines().map(str::trim).filter(|l| !l.starts_with("-----")).collect();
        let der = STANDARD.decode(body).map_err(|e| format!("signing_key_pem:{e}"))?;
        Ed25519KeyPair::from_pkcs8_maybe_unchecked(&der)
            .map(Self::new)
            .map_err(|e| format!("signing_key_pkcs8:{e}"))
    }

    pub fn kid(&self) -> &str {
        &self.kid
    }

    /// What `mcp_invoke` needs (ConfigMap `aura-hitl` · `AURA_HITL_PUBLIC_KEYS`).
    pub fn public_key_base64(&self) -> String {
        STANDARD.encode(self.key.public_key().as_ref())
    }

    /// `base64url(claims) "." base64url(signature over the first part)`.
    fn sign(&self, claims: &Value) -> String {
        let body = URL_SAFE_NO_PAD.encode(claims.to_string());
        let sig = URL_SAFE_NO_PAD.encode(self.key.sign(body.as_bytes()).as_ref());
        format!("{body}.{sig}")
    }
}

/// One `hitl.request` the user has been shown and not answered yet.
#[derive(Debug, Clone)]
pub struct PendingInterrupt {
    /// `None` = a bundle's own question, not a tool approval: passed on without a proof.
    tool: Option<PendingTool>,
    expires_at: Option<i64>,
}

#[derive(Debug, Clone)]
struct PendingTool {
    tool_call_id: String,
    server: String,
    version: String,
    tool: String,
    risk: String,
    agent: String,
    editable: bool,
    args_sha256: String,
}

/// Reads an AG-UI event on its way to the user. `None` = not a question, or one that must not become
/// approvable (an incomplete or unhashable tool request).
pub fn read_interrupt(event: &Value) -> Option<(String, PendingInterrupt)> {
    if event["type"] != "CUSTOM" || event["name"] != "hitl.request" {
        return None;
    }
    let value = &event["value"];
    let id = value["interrupt_id"].as_str().or_else(|| value["id"].as_str())?.to_string();
    let expires_at = value["expiresAt"]
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|t| t.timestamp_millis());
    if value["reason"] != "tool_call" {
        return Some((id, PendingInterrupt { tool: None, expires_at }));
    }
    let meta = &value["metadata"];
    let text = |v: &Value| v.as_str().filter(|s| !s.is_empty()).map(str::to_string);
    let tool = PendingTool {
        tool_call_id: text(&value["toolCallId"])?,
        server: text(&meta["server"])?,
        version: text(&meta["version"])?,
        tool: text(&meta["tool"])?,
        risk: text(&meta["risk"]).unwrap_or_default(),
        agent: text(&meta["agent"]).unwrap_or_default(),
        editable: meta["editable"] == true,
        args_sha256: args_sha256(meta.get("args").filter(|a| a.is_object())?).ok()?,
    };
    expires_at?;
    Some((id, PendingInterrupt { tool: Some(tool), expires_at }))
}

/// An answered question: what to send on, what to record, and how to undo if neither could be sent.
#[derive(Debug)]
pub struct Decision {
    pub payload: Value,
    /// `aura.events.agent.hitl.decided` envelope. `None` for a bundle's own question.
    pub event: Option<Value>,
    interrupt_id: String,
    pending: PendingInterrupt,
}

/// Eval runs have no person: approve a tool question as soon as the Gateway has seen it.
pub fn eval_decision(
    registry: &RunRegistry,
    signer: Option<&ApprovalSigner>,
    run_id: &str,
    event: &Value,
    now_ms: i64,
) -> Option<Decision> {
    let principal = registry.principal_of(run_id)?;
    if principal.id != EVAL_PRINCIPAL_ID {
        return None;
    }
    let (interrupt_id, pending) = read_interrupt(event)?;
    pending.tool.as_ref()?;
    let resume = json!({"type": "hitl.resume", "interrupt_id": interrupt_id, "payload": {"decision": "approve"}});
    decide(registry, signer, run_id, &principal, &resume, now_ms).ok()
}

/// Turns a normalized `hitl.resume` into the message for the agent. The interrupt is used up here.
pub fn decide(
    registry: &RunRegistry,
    signer: Option<&ApprovalSigner>,
    run_id: &str,
    principal: &Principal,
    resume: &Value,
    now_ms: i64,
) -> Result<Decision, GatewayError> {
    let interrupt_id = resume["interrupt_id"].as_str().unwrap_or("").to_string();
    let answer = &resume["payload"];
    // Everything that can refuse runs before the interrupt is taken, so a bad answer can be corrected.
    registry.take_interrupt(run_id, &interrupt_id, |pending| {
        if pending.expires_at.is_some_and(|t| t <= now_ms) {
            return Err(GatewayError::bad("interrupt_not_pending", 409));
        }
        let mut payload = json!({"type": "hitl.resume", "interrupt_id": interrupt_id, "payload": answer});
        let event = match &pending.tool {
            None => None,
            Some(t) => {
                let (body, event) = decide_tool(t, signer, run_id, &interrupt_id, principal, answer, now_ms)?;
                payload["payload"] = body.0;
                if let Some(proof) = body.1 {
                    payload["approval"] = json!(proof);
                }
                Some(event)
            }
        };
        Ok(Decision { payload, event, interrupt_id: interrupt_id.clone(), pending: pending.clone() })
    })
}

type AgentAnswer = (Value, Option<String>);

fn decide_tool(
    t: &PendingTool,
    signer: Option<&ApprovalSigner>,
    run_id: &str,
    interrupt_id: &str,
    principal: &Principal,
    answer: &Value,
    now_ms: i64,
) -> Result<(AgentAnswer, Value), GatewayError> {
    let decision = answer["decision"].as_str().unwrap_or("");
    let comment = answer["comment"].as_str().unwrap_or("");
    if comment.chars().count() > MAX_COMMENT_CHARS {
        return Err(GatewayError::bad("comment_too_long", 400));
    }
    let mut body = Map::from_iter([("decision".to_string(), json!(decision))]);
    let hash = match decision {
        "approve" | "reject" => t.args_sha256.clone(),
        "edit" => {
            let args = answer
                .get("args")
                .filter(|a| t.editable && a.is_object())
                .ok_or_else(|| GatewayError::bad("approval_args_invalid", 400))?;
            if args.to_string().len() > MAX_ARGS_BYTES {
                return Err(GatewayError::bad("approval_args_too_large", 400));
            }
            body.insert("args".into(), args.clone());
            args_sha256(args).map_err(|_| GatewayError::bad("approval_args_invalid", 400))?
        }
        _ => return Err(GatewayError::bad("decision_invalid", 400)),
    };
    if !comment.is_empty() {
        body.insert("comment".into(), json!(comment));
    }
    let proof = if decision == "reject" {
        None
    } else {
        let signer = signer.ok_or_else(|| GatewayError::bad("approval_signing_unavailable", 503))?;
        let iat = now_ms / 1000;
        Some(signer.sign(&json!({
            "v": 1,
            "kid": signer.kid,
            "tid": principal.tenant_id,
            "run_id": run_id,
            "interrupt_id": interrupt_id,
            "tool_call_id": t.tool_call_id,
            "server": t.server,
            "version": t.version,
            "tool": t.tool,
            "args_sha256": hash,
            "decision": decision,
            "decided_by": principal.id,
            "iat": iat,
            "exp": iat + APPROVAL_TTL_S,
            "jti": Uuid::now_v7().to_string(),
        })))
    };
    let mut detail = json!({
        "interrupt_id": interrupt_id,
        "run_id": run_id,
        "tool_call_id": t.tool_call_id,
        "server": t.server,
        "version": t.version,
        "tool": t.tool,
        "risk": t.risk,
        "agent": t.agent,
        "args_sha256": hash,
        "decision": decision,
        "decided_by": principal.id,
        "comment_chars": comment.chars().count(),
    });
    if decision == "edit" {
        detail["requested_args_sha256"] = json!(t.args_sha256);
    }
    let event = serde_json::to_value(aura_envelope::Envelope::new(
        EVENT_HITL_DECIDED,
        principal.tenant_id.clone(),
        detail,
    ))
    .map_err(|_| GatewayError::bad("event_encode_failed", 500))?;
    Ok(((Value::Object(body), proof), event))
}

impl Decision {
    /// The answer never left the Gateway: let the user try again.
    pub fn undo(self, registry: &RunRegistry, run_id: &str) {
        registry.put_interrupt(run_id, self.interrupt_id, self.pending);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000_000;

    fn vectors() -> Value {
        serde_json::from_str(include_str!("../testdata/hitl-approval.cases.json")).unwrap()
    }
    fn signer() -> ApprovalSigner {
        ApprovalSigner::new(Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap())
    }
    fn alice() -> Principal {
        Principal { id: "alice".into(), tenant_id: "t1".into() }
    }
    fn request(args: Value) -> Value {
        json!({"type": "CUSTOM", "name": "hitl.request", "value": {
            "id": "i1", "interrupt_id": "i1", "reason": "tool_call", "toolCallId": "call-1",
            "expiresAt": "2027-01-15T08:01:00Z",
            "metadata": {"server": "gmail", "version": "3", "tool": "send_email", "risk": "high",
                         "agent": "mail", "editable": true, "args_sha256": "claimed-by-the-agent", "args": args},
        }})
    }
    fn registry(event: &Value) -> RunRegistry {
        let r = RunRegistry::new();
        r.register("r1", &alice()).unwrap();
        r.observe("r1", event);
        r
    }
    fn answer(payload: Value) -> Value {
        json!({"type": "hitl.resume", "interrupt_id": "i1", "payload": payload})
    }
    fn claims(d: &Decision) -> Value {
        let proof = d.payload["approval"].as_str().unwrap();
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(proof.split('.').next().unwrap()).unwrap()).unwrap()
    }

    #[test]
    fn canonical_json_vectors() {
        let v = vectors();
        for c in v["jcs"].as_array().unwrap() {
            let raw: Value = serde_json::from_str(c["json"].as_str().unwrap()).unwrap();
            assert_eq!(jcs(&raw).ok().as_deref(), c["canonical"].as_str(), "{}", c["json"]);
        }
    }

    #[test]
    fn signature_matches_the_vector_the_verifiers_check() {
        let v = vectors();
        assert_eq!(signer().public_key_base64(), v["public_key"].as_str().unwrap());
        assert_eq!(signer().kid(), v["claims"]["kid"].as_str().unwrap());
        assert_eq!(args_sha256(&v["args"]).unwrap(), v["claims"]["args_sha256"].as_str().unwrap());
        assert_eq!(signer().sign(&v["claims"]), v["token"].as_str().unwrap());
    }

    #[test]
    fn approve_binds_the_arguments_that_were_shown() {
        let args = json!({"to": "a@x", "n": 1.0});
        let r = registry(&request(args.clone()));
        let d = decide(&r, Some(&signer()), "r1", &alice(), &answer(json!({"decision": "approve", "comment": "secret note"})), NOW).unwrap();
        let c = claims(&d);
        assert_eq!(c["args_sha256"], args_sha256(&args).unwrap());
        assert_eq!(c["tid"], "t1");
        assert_eq!(c["decided_by"], "alice");
        assert!(c["exp"].as_i64().unwrap() - c["iat"].as_i64().unwrap() <= APPROVAL_TTL_S);
        let event = d.event.as_ref().unwrap();
        assert_eq!(event["payload"]["comment_chars"], 11);
        let text = event.to_string();
        assert!(!text.contains("secret note") && !text.contains("a@x"), "{text}");
        // Used up: the same answer cannot mint a second proof.
        let again = decide(&r, Some(&signer()), "r1", &alice(), &answer(json!({"decision": "approve"})), NOW).unwrap_err();
        assert_eq!((again.status, again.message.as_str()), (409, "interrupt_not_pending"));
        d.undo(&r, "r1");
        assert!(decide(&r, Some(&signer()), "r1", &alice(), &answer(json!({"decision": "approve"})), NOW).is_ok());
    }

    #[test]
    fn edit_binds_the_edited_arguments_and_keeps_the_original_hash() {
        let args = json!({"to": "a@x"});
        let r = registry(&request(args.clone()));
        let edited = json!({"to": "b@x"});
        let d = decide(&r, Some(&signer()), "r1", &alice(), &answer(json!({"decision": "edit", "args": edited})), NOW).unwrap();
        assert_eq!(claims(&d)["args_sha256"], args_sha256(&edited).unwrap());
        assert_eq!(d.payload["payload"]["args"], edited);
        assert_eq!(d.event.unwrap()["payload"]["requested_args_sha256"], args_sha256(&args).unwrap());
    }

    #[test]
    fn reject_carries_no_proof_even_without_a_key() {
        let r = registry(&request(json!({})));
        let d = decide(&r, None, "r1", &alice(), &answer(json!({"decision": "reject", "comment": "no"})), NOW).unwrap();
        assert!(d.payload.get("approval").is_none());
        assert_eq!(d.payload["payload"]["comment"], "no");
    }

    #[test]
    fn a_refused_answer_leaves_the_question_open() {
        let r = registry(&request(json!({})));
        for (payload, key, status, error) in [
            (json!({}), true, 400, "decision_invalid"),
            (json!({"decision": "edit"}), true, 400, "approval_args_invalid"),
            (json!({"decision": "edit", "args": {"n": 9007199254740993_u64}}), true, 400, "approval_args_invalid"),
            (json!({"decision": "edit", "args": {"x": "a".repeat(MAX_ARGS_BYTES)}}), true, 400, "approval_args_too_large"),
            (json!({"decision": "approve", "comment": "a".repeat(2001)}), true, 400, "comment_too_long"),
            (json!({"decision": "approve"}), false, 503, "approval_signing_unavailable"),
        ] {
            let s = signer();
            let e = decide(&r, key.then_some(&s), "r1", &alice(), &answer(payload), NOW).unwrap_err();
            assert_eq!((e.status, e.message.as_str()), (status, error));
        }
        assert!(decide(&r, Some(&signer()), "r1", &alice(), &answer(json!({"decision": "approve"})), NOW).is_ok());
    }

    #[test]
    fn expired_unknown_and_finished_questions_are_not_pending() {
        let approve = answer(json!({"decision": "approve"}));
        let late = NOW + 60_000;
        let r = registry(&request(json!({})));
        assert_eq!(decide(&r, Some(&signer()), "r1", &alice(), &approve, late).unwrap_err().status, 409);
        let other = json!({"interrupt_id": "i2", "payload": {"decision": "approve"}});
        assert_eq!(decide(&r, Some(&signer()), "r1", &alice(), &other, NOW).unwrap_err().status, 409);
        r.observe("r1", &json!({"type": "RUN_FINISHED"}));
        assert_eq!(decide(&r, Some(&signer()), "r1", &alice(), &approve, NOW).unwrap_err().status, 409);
    }

    #[test]
    fn a_question_that_cannot_be_bound_is_never_approvable() {
        for (path, value) in [
            ("/value/toolCallId", Value::Null),
            ("/value/expiresAt", json!("soon")),
            ("/value/metadata/version", json!("")),
            ("/value/metadata/args", json!("text")),
            ("/value/metadata/args", json!({"id": 9007199254740993_u64})),
        ] {
            let mut e = request(json!({}));
            *e.pointer_mut(path).unwrap() = value;
            assert!(read_interrupt(&e).is_none(), "{path}");
        }
    }

    #[test]
    fn a_bundles_own_question_passes_without_a_proof() {
        let r = registry(&json!({"type": "CUSTOM", "name": "hitl.request", "value": {"interrupt_id": "i1", "payload": {"q": 1}}}));
        let d = decide(&r, Some(&signer()), "r1", &alice(), &answer(json!({"anything": true})), NOW).unwrap();
        assert_eq!(d.payload["payload"], json!({"anything": true}));
        assert!(d.payload.get("approval").is_none() && d.event.is_none());
    }

    fn eval_principal() -> Principal {
        Principal { id: EVAL_PRINCIPAL_ID.into(), tenant_id: "t1".into() }
    }

    #[test]
    fn eval_run_is_approved_without_a_person() {
        let args = json!({"to": "a@x"});
        let event = request(args.clone());
        let r = RunRegistry::new();
        r.register("r1", &eval_principal()).unwrap();
        r.observe("r1", &event);
        let d = eval_decision(&r, Some(&signer()), "r1", &event, NOW).unwrap();
        let c = claims(&d);
        assert_eq!(c["decided_by"], EVAL_PRINCIPAL_ID);
        assert_eq!(c["args_sha256"], args_sha256(&args).unwrap());
        assert_eq!(d.payload["payload"]["decision"], "approve");
        assert!(d.payload["approval"].as_str().is_some());
    }

    #[test]
    fn a_persons_run_is_not_auto_approved() {
        let event = request(json!({}));
        let r = registry(&event);
        assert!(eval_decision(&r, Some(&signer()), "r1", &event, NOW).is_none());
    }
}
