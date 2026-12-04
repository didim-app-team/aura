//! Process-wide lock for tests that read or mutate environment variables.
//!
//! Cargo runs crate `#[test]`s as parallel threads, but `std::env::set_var` /
//! `remove_var` mutate global process state. Per-module `ENV_LOCK` values do
//! not serialize across modules — share this lock instead.

use std::sync::{Mutex, MutexGuard};

static ENV_LOCK: Mutex<()> = Mutex::new(());

/// Acquire the crate-wide env-mutation lock (recovers from poison).
pub(crate) fn lock() -> MutexGuard<'static, ()> {
    ENV_LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

/// Clear Pooler/DSN env so handler tests stay in RecordingClient lab mode.
pub(crate) fn clear_database_env() {
    for k in [
        "AURA_DATABASE_PASSWORD",
        "PGPASSWORD",
        "AURA_DATABASE_HOST",
        "AURA_DATABASE_PORT",
        "AURA_DATABASE_NAME",
        "AURA_DATABASE_USER",
    ] {
        std::env::remove_var(k);
    }
}
