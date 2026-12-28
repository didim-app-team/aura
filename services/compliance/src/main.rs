//! aura-compliance-erase — runs approved erase requests (`compliance_requests` + `job_runs`).
//! `--once` processes what is due and exits.

use aura_compliance_erase::{process_next, secrets::K8s, streams::Nats, SETTLE_MINUTES};
use aura_transit::HttpTransit;
use aura_memory::job_runs;
use aura_memory::object_gc::BUCKET;
use aura_memory::s3_env::s3_env_from_env;
use aura_memory::sqlx_client::{open_pg_client, OpenClient};
use aura_s3::S3Client;
use std::time::Duration;

const IDLE: Duration = Duration::from_secs(30);

fn env(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|s| !s.is_empty())
}

/// Everything that is due. Connections are opened per round, so a restarted DB or NATS heals itself.
fn round(settle: i64) -> Result<Nats, String> {
    let nats = Nats::connect(&env("NATS_URL").ok_or("NATS_URL required")?)?;
    let s3 = s3_env_from_env().ok_or("AURA_S3_ENDPOINT / ACCESS_KEY_ID / ACCESS_SECRET_KEY required")?;
    let s3 = S3Client::new(&s3.endpoint, &s3.region, &s3.access_key_id, &s3.secret_access_key, BUCKET);
    let k8s = K8s::from_env()?;
    let transit = HttpTransit::from_env().map_err(|e| e.to_string())?;
    let mut pg = match open_pg_client().map_err(|e| e.to_string())? {
        OpenClient::Live(c) => c,
        OpenClient::Lab(_) => return Err("AURA_DATABASE_PASSWORD required".into()),
    };
    while let Some(line) = process_next(&mut pg, &s3, &nats, &k8s, &transit, settle).map_err(|e| e.to_string())? {
        eprintln!("aura-compliance-erase {line}");
    }
    job_runs::publish_pending(&mut pg, &nats)?;
    Ok(nats)
}

fn main() {
    let settle = match env("AURA_ERASE_SETTLE_MINUTES").map(|s| s.trim().parse::<i64>()) {
        None => SETTLE_MINUTES,
        Some(Ok(n)) if n >= 0 => n,
        Some(_) => {
            eprintln!("aura-compliance-erase error: AURA_ERASE_SETTLE_MINUTES must be a number >= 0");
            std::process::exit(2)
        }
    };
    let once = std::env::args().any(|a| a == "--once");
    loop {
        let waited = round(settle).and_then(|nats| {
            if once {
                return Ok(());
            }
            nats.wait("aura_compliance_erase", "aura.tasks.compliance.erase", IDLE)
        });
        if let Err(e) = &waited {
            eprintln!("aura-compliance-erase error: {e}");
        }
        if once {
            std::process::exit(i32::from(waited.is_err()));
        }
        if waited.is_err() {
            std::thread::sleep(IDLE);
        }
    }
}
