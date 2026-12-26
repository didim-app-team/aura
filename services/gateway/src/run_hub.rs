//! The frames of each run, kept in memory for readers that attach late or come back (`after_seq`).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::sync::Notify;

use crate::{
    build_control_subject, build_stream_subject, eval_decision, normalize_stream_to_ag_ui,
    stamp_missing_seqs, stream_payload_is_terminal, ApprovalSigner, InflightReleaseOnce, RunRegistry,
    EVENT_HITL_DECIDED, RUN_EXPIRY_MS,
};

#[derive(Debug, Clone, Copy)]
pub struct RunTimes {
    /// No frame for this long: the run's end was lost.
    pub lost: Duration,
    /// How long a finished run can still be read.
    pub keep: Duration,
}

impl Default for RunTimes {
    fn default() -> Self {
        Self { lost: Duration::from_millis(RUN_EXPIRY_MS), keep: Duration::from_secs(300) }
    }
}

pub struct RunHub {
    frames: tokio::sync::Mutex<Vec<String>>,
    changed: Notify,
    done: AtomicBool,
    discard: Notify,
    /// Frees the run's quota slot, at the end or when its reader leaves.
    pub release: Arc<InflightReleaseOnce>,
}

impl RunHub {
    pub fn is_done(&self) -> bool {
        self.done.load(Ordering::SeqCst)
    }

    pub async fn frames(&self) -> tokio::sync::MutexGuard<'_, Vec<String>> {
        self.frames.lock().await
    }

    /// Returns when frame `idx` exists or the run is done.
    pub async fn wait_for(&self, idx: usize) {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if self.is_done() || self.frames.lock().await.len() > idx {
                return;
            }
            changed.await;
        }
    }

    async fn push(&self, frames: Vec<String>) {
        self.frames.lock().await.extend(frames);
        self.changed.notify_waiters();
    }
}

#[derive(Clone)]
struct EvalApprove {
    nats: async_nats::Client,
    js: async_nats::jetstream::Context,
    signer: Option<Arc<ApprovalSigner>>,
}

#[derive(Clone)]
pub struct RunHubs {
    hubs: Arc<Mutex<HashMap<String, Arc<RunHub>>>>,
    registry: Arc<RunRegistry>,
    times: RunTimes,
    eval: Option<EvalApprove>,
}

impl RunHubs {
    pub fn new(registry: Arc<RunRegistry>, times: RunTimes) -> Self {
        Self { hubs: Arc::default(), registry, times, eval: None }
    }

    /// Live Gateway: eval `hitl.request` frames are approved on the replica that owns the run.
    pub fn with_eval_approve(
        mut self,
        nats: async_nats::Client,
        js: async_nats::jetstream::Context,
        signer: Option<ApprovalSigner>,
    ) -> Self {
        self.eval = Some(EvalApprove { nats, js, signer: signer.map(Arc::new) });
        self
    }

    pub fn get(&self, run_id: &str) -> Option<Arc<RunHub>> {
        self.hubs.lock().unwrap().get(run_id).cloned()
    }

    pub fn len(&self) -> usize {
        self.hubs.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Call before the task is published on the same connection: then no frame comes too early.
    pub async fn start(
        &self,
        nats: &async_nats::Client,
        run_id: &str,
        release: Arc<InflightReleaseOnce>,
    ) -> Result<(), String> {
        let subject = build_stream_subject(run_id).map_err(|e| e.message)?;
        let sub = nats.subscribe(subject).await.map_err(|e| format!("stream_subscribe_failed:{e}"))?;
        let hub = Arc::new(RunHub {
            frames: Default::default(),
            changed: Notify::new(),
            done: AtomicBool::new(false),
            discard: Notify::new(),
            release,
        });
        self.hubs.lock().unwrap().insert(run_id.to_string(), hub.clone());
        let (hubs, run_id) = (self.clone(), run_id.to_string());
        tokio::spawn(async move {
            tokio::select! {
                _ = hubs.collect(&run_id, &hub, sub) => tokio::time::sleep(hubs.times.keep).await,
                _ = hub.discard.notified() => {}
            }
            hubs.registry.remove(&run_id);
            hubs.hubs.lock().unwrap().remove(&run_id);
        });
        Ok(())
    }

    /// The task was not published, so nobody will ever ask for this run.
    pub fn discard(&self, run_id: &str) {
        if let Some(hub) = self.get(run_id) {
            hub.discard.notify_one();
        }
    }

    /// Until the terminal frame. A run whose terminal frame was lost ends with `RUN_ERROR`, so that
    /// readers do not wait for it.
    async fn collect(&self, run_id: &str, hub: &RunHub, mut sub: async_nats::Subscriber) {
        let mut next_seq = 0;
        loop {
            let Ok(Some(msg)) = tokio::time::timeout(self.times.lost, sub.next()).await else {
                tracing::warn!(run_id, "run ended without a result");
                let lost = json!({
                    "type": "RUN_ERROR", "code": "run_lost", "message": "실행 결과를 받지 못했습니다. 다시 시도해 주세요.",
                });
                hub.push(self.to_client(run_id, vec![lost], &mut next_seq)).await;
                break;
            };
            let data = String::from_utf8_lossy(&msg.payload).to_string();
            let terminal = stream_payload_is_terminal(&data);
            let frames = match serde_json::from_str::<Value>(&data) {
                Ok(frame) => self.to_client(run_id, normalize_stream_to_ag_ui(&frame), &mut next_seq),
                Err(_) => vec![data],
            };
            hub.push(frames.clone()).await;
            self.approve_eval(run_id, &frames).await;
            if terminal {
                break;
            }
        }
        hub.release.release_once().await;
        hub.done.store(true, Ordering::SeqCst);
        hub.changed.notify_waiters();
    }

    async fn approve_eval(&self, run_id: &str, frames: &[String]) {
        let Some(eval) = &self.eval else { return };
        for frame in frames {
            let Ok(event) = serde_json::from_str::<Value>(frame) else { continue };
            let Some(decision) = eval_decision(
                &self.registry,
                eval.signer.as_deref(),
                run_id,
                &event,
                chrono::Utc::now().timestamp_millis(),
            ) else {
                continue;
            };
            let Ok(subject) = build_control_subject(run_id) else {
                decision.undo(&self.registry, run_id);
                continue;
            };
            let sent = async {
                if let Some(event) = &decision.event {
                    let bytes = serde_json::to_vec(event).unwrap_or_default();
                    eval.js
                        .publish(EVENT_HITL_DECIDED, bytes.into())
                        .await
                        .map_err(|e| e.to_string())?
                        .await
                        .map_err(|e| e.to_string())?;
                }
                let bytes = serde_json::to_vec(&decision.payload).unwrap_or_default();
                eval.nats.publish(subject, bytes.into()).await.map_err(|e| e.to_string())?;
                Ok::<(), String>(())
            }
            .await;
            if let Err(e) = sent {
                tracing::warn!(run_id, error = %e, "eval approval was not delivered");
                decision.undo(&self.registry, run_id);
            }
        }
    }

    fn to_client(&self, run_id: &str, events: Vec<Value>, next_seq: &mut u64) -> Vec<String> {
        stamp_missing_seqs(events, next_seq)
            .into_iter()
            .inspect(|e| self.registry.observe(run_id, e))
            .map(|e| e.to_string())
            .collect()
    }
}
