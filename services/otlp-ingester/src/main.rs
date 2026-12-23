//! aura-otlp-ingester — NATS Core `aura.otel.traces` (queue group) → Phoenix schema in `aura-pg`.

use aura_otlp_ingester::buffer::{run_writer, Stats};
use aura_otlp_ingester::config::{self, Settings};
use aura_otlp_ingester::ingest::{accept, PROJECT_HEADER};
use aura_otlp_ingester::store::{PgStore, EXPECTED_REVISION, PHOENIX_VERSION, RETENTION_DAYS};
use futures_util::StreamExt;
use sqlx::postgres::PgPoolOptions;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::signal::unix::{signal, SignalKind};
use tokio::sync::mpsc;

async fn check_schema(store: &PgStore, ok: &AtomicBool) {
    let now = match store.revision().await {
        Ok(Some(rev)) if rev == EXPECTED_REVISION => true,
        Ok(rev) => {
            eprintln!(
                "aura-otlp-ingester paused: alembic_version={rev:?} expected {EXPECTED_REVISION} (Phoenix {PHOENIX_VERSION})"
            );
            false
        }
        Err(e) => {
            eprintln!("aura-otlp-ingester paused: schema check failed: {e}");
            false
        }
    };
    if ok.swap(now, Ordering::Relaxed) != now && now {
        eprintln!("aura-otlp-ingester resumed: alembic_version={EXPECTED_REVISION}");
    }
}

async fn run(s: Settings) -> Result<(), String> {
    let pool = PgPoolOptions::new()
        .max_connections(s.pool_size)
        .connect_lazy(&s.database_url)
        .map_err(|e| format!("pg:{e}"))?;
    let store = PgStore::new(pool, &s.schema).map_err(|e| e.to_string())?;
    let nats = aura_nats::connect_from_env(&s.nats_url).await.map_err(|e| format!("nats:{e}"))?;
    let mut sub = nats
        .queue_subscribe(s.subject.clone(), s.queue.clone())
        .await
        .map_err(|e| format!("subscribe:{e}"))?;

    let stats = Arc::new(Stats::default());
    let schema_ok = Arc::new(AtomicBool::new(false));
    check_schema(&store, &schema_ok).await;
    let (tx, rx) = mpsc::channel(s.channel_capacity);
    let writer = tokio::spawn(run_writer(rx, store.clone(), s.buffer, stats.clone()));

    let bg = {
        let (store, ok, stats) = (store.clone(), schema_ok.clone(), stats.clone());
        let mut check = tokio::time::interval(s.schema_check_interval);
        let mut retention = tokio::time::interval(s.retention_interval);
        let mut report = tokio::time::interval(s.stats_interval);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = check.tick() => check_schema(&store, &ok).await,
                    _ = retention.tick() => {
                        if !ok.load(Ordering::Relaxed) { continue; }
                        let cutoff = chrono::Utc::now() - chrono::Duration::days(RETENTION_DAYS);
                        match store.delete_older_than(cutoff).await {
                            Ok(n) if n > 0 => eprintln!("aura-otlp-ingester retention deleted traces={n}"),
                            Ok(_) => {}
                            Err(e) => eprintln!("aura-otlp-ingester retention failed: {e}"),
                        }
                    }
                    _ = report.tick() => {
                        let [rcv, wr, full, inv, paused, wfail] = stats.snapshot();
                        eprintln!(
                            "aura-otlp-ingester stats received={rcv} written={wr} dropped_full={full} \
                             dropped_invalid_msgs={inv} dropped_paused={paused} dropped_write={wfail}"
                        );
                    }
                }
            }
        })
    };

    eprintln!("aura-otlp-ingester subject={} queue={} schema={}", s.subject, s.queue, s.schema);
    let mut term = signal(SignalKind::terminate()).map_err(|e| e.to_string())?;
    loop {
        tokio::select! {
            msg = sub.next() => {
                let Some(msg) = msg else { break };
                let project = msg.headers.as_ref().and_then(|h| h.get(PROJECT_HEADER)).map(|v| v.as_str());
                accept(project, &msg.payload, schema_ok.load(Ordering::Relaxed), &tx, &stats);
            }
            _ = term.recv() => break,
            _ = tokio::signal::ctrl_c() => break,
        }
    }
    let _ = sub.unsubscribe().await;
    drop(tx);
    let _ = writer.await;
    bg.abort();
    let [rcv, wr, ..] = stats.snapshot();
    eprintln!("aura-otlp-ingester stopped received={rcv} written={wr}");
    Ok(())
}

#[tokio::main]
async fn main() {
    let settings = match config::from_lookup(|k| std::env::var(k).ok()) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("aura-otlp-ingester config: {e}");
            std::process::exit(2);
        }
    };
    if let Err(e) = run(settings).await {
        eprintln!("aura-otlp-ingester fatal: {e}");
        std::process::exit(1);
    }
}
