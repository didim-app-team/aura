//! Postgres helpers for `local_auth_credentials` (Pooler + tenant GUC).

use crate::{AuthError, Credential, CredentialStatus};
use aura_tenant_tx::SET_TENANT_GUC_SQL;
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, Row};

pub async fn connect(dsn: &str) -> Result<PgPool, AuthError> {
    PgPoolOptions::new()
        .max_connections(5)
        .connect(dsn)
        .await
        .map_err(|_| AuthError::Store("connect"))
}

/// Resolve login `tenant_id` field: UUID as-is, else `tenant_meta.display_name` (ci).
pub async fn resolve_tenant_id(pool: &PgPool, input: &str) -> Result<String, AuthError> {
    let input = input.trim();
    if input.is_empty() {
        return Err(AuthError::EmptyField("tenant_id"));
    }
    if crate::looks_like_uuid(input) {
        return Ok(uuid::Uuid::parse_str(input)
            .map(|u| u.to_string())
            .map_err(|_| AuthError::InvalidCredentials)?);
    }
    let rows = sqlx::query(
        r#"SELECT id::text AS id
           FROM tenant_meta
           WHERE lower(btrim(display_name)) = lower(btrim($1))
           LIMIT 2"#,
    )
    .bind(input)
    .fetch_all(pool)
    .await
    .map_err(|_| AuthError::Store("select"))?;
    let ids: Vec<String> = rows.iter().map(|r| r.get::<String, _>("id")).collect();
    crate::resolve_tenant_ref(input, &ids)
}

pub async fn get(
    pool: &PgPool,
    tenant_id: &str,
    username: &str,
) -> Result<Option<Credential>, AuthError> {
    let mut tx = pool
        .begin()
        .await
        .map_err(|_| AuthError::Store("begin"))?;
    sqlx::query(SET_TENANT_GUC_SQL)
        .bind(tenant_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AuthError::Store("tenant_guc"))?;
    let row = sqlx::query(
        r#"SELECT tenant_id::text, username, principal_id, password_hash, status
           FROM local_auth_credentials
           WHERE username = $1
           LIMIT 1"#,
    )
    .bind(username)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| AuthError::Store("select"))?;
    tx.commit()
        .await
        .map_err(|_| AuthError::Store("commit"))?;
    Ok(row.map(|r| Credential {
        tenant_id: r.get("tenant_id"),
        username: r.get("username"),
        principal_id: r.get("principal_id"),
        password_hash: r.get("password_hash"),
        status: CredentialStatus::parse(r.get::<String, _>("status").as_str())
            .unwrap_or(CredentialStatus::Disabled),
    }))
}

pub async fn get_by_principal(
    pool: &PgPool,
    tenant_id: &str,
    principal_id: &str,
) -> Result<Option<Credential>, AuthError> {
    let mut tx = pool
        .begin()
        .await
        .map_err(|_| AuthError::Store("begin"))?;
    sqlx::query(SET_TENANT_GUC_SQL)
        .bind(tenant_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AuthError::Store("tenant_guc"))?;
    let row = sqlx::query(
        r#"SELECT tenant_id::text, username, principal_id, password_hash, status
           FROM local_auth_credentials
           WHERE principal_id = $1
           LIMIT 1"#,
    )
    .bind(principal_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| AuthError::Store("select"))?;
    tx.commit()
        .await
        .map_err(|_| AuthError::Store("commit"))?;
    Ok(row.map(|r| Credential {
        tenant_id: r.get("tenant_id"),
        username: r.get("username"),
        principal_id: r.get("principal_id"),
        password_hash: r.get("password_hash"),
        status: CredentialStatus::parse(r.get::<String, _>("status").as_str())
            .unwrap_or(CredentialStatus::Disabled),
    }))
}

pub async fn upsert(pool: &PgPool, cred: &Credential) -> Result<(), AuthError> {
    let mut tx = pool
        .begin()
        .await
        .map_err(|_| AuthError::Store("begin"))?;
    sqlx::query(SET_TENANT_GUC_SQL)
        .bind(&cred.tenant_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AuthError::Store("tenant_guc"))?;
    let tid: uuid::Uuid = cred
        .tenant_id
        .parse()
        .map_err(|_| AuthError::EmptyField("tenant_id"))?;
    sqlx::query(
        r#"INSERT INTO local_auth_credentials
             (tenant_id, username, principal_id, password_hash, status, updated_at)
           VALUES ($1, $2, $3, $4, $5, now())
           ON CONFLICT (tenant_id, username) DO UPDATE SET
             principal_id = EXCLUDED.principal_id,
             password_hash = EXCLUDED.password_hash,
             status = EXCLUDED.status,
             updated_at = now()"#,
    )
    .bind(tid)
    .bind(&cred.username)
    .bind(&cred.principal_id)
    .bind(&cred.password_hash)
    .bind(cred.status.as_str())
    .execute(&mut *tx)
    .await
    .map_err(|_| AuthError::Store("upsert"))?;
    tx.commit()
        .await
        .map_err(|_| AuthError::Store("commit"))?;
    Ok(())
}
