use serde::Deserialize;
use sqlx::{PgPool, Postgres, Transaction};
use subtle::ConstantTimeEq;

use crate::ApiError;

#[derive(Clone)]
pub struct Registry {
    pool: PgPool,
}

#[derive(Deserialize)]
pub struct DeviceGrant {
    pub projects: Vec<String>,
    pub profiles: Vec<String>,
    pub capacity: i32,
}

pub struct DeviceAccess {
    pub grant: DeviceGrant,
    _lock: Transaction<'static, Postgres>,
}

impl Registry {
    pub async fn connect(url: &str) -> Result<Self, sqlx::Error> {
        let pool = PgPool::connect(url).await?;
        let mut tx = pool.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock(24780915617490274)")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS pika_device_migrations (version integer PRIMARY KEY)",
        )
        .execute(&mut *tx)
        .await?;
        let pending =
            sqlx::query("INSERT INTO pika_device_migrations VALUES (1) ON CONFLICT DO NOTHING")
                .execute(&mut *tx)
                .await?
                .rows_affected()
                == 1;
        if pending {
            sqlx::raw_sql(include_str!("../migrations/001_device_registry.sql"))
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(Self { pool })
    }

    pub async fn provision(
        &self,
        device: &str,
        enrollment: &[u8; 32],
        grant: &DeviceGrant,
    ) -> Result<bool, ApiError> {
        let mut tx = self.pool.begin().await?;
        let changed = sqlx::query(
            "INSERT INTO pika_device_registry AS registry (id, enrollment_digest, projects, profiles, capacity)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (id) DO UPDATE SET enrollment_digest = EXCLUDED.enrollment_digest,
                 projects = EXCLUDED.projects, profiles = EXCLUDED.profiles, capacity = EXCLUDED.capacity,
                 credential_digest = NULL, revoked_at = NULL
             WHERE registry.revoked_at IS NOT NULL",
        ).bind(device).bind(enrollment.as_slice()).bind(&grant.projects).bind(&grant.profiles).bind(grant.capacity)
            .execute(&mut *tx).await?.rows_affected() == 1;
        if changed {
            if !record_token(&mut tx, device, enrollment).await? {
                return Err(ApiError::Conflict);
            }
        } else {
            let same = sqlx::query_scalar::<_, bool>(
                "SELECT enrollment_digest = $2 AND projects = $3 AND profiles = $4 AND capacity = $5
                 FROM pika_device_registry WHERE id = $1",
            ).bind(device).bind(enrollment.as_slice()).bind(&grant.projects).bind(&grant.profiles).bind(grant.capacity)
                .fetch_one(&mut *tx).await?;
            if !same {
                return Err(ApiError::Conflict);
            }
        }
        tx.commit().await?;
        Ok(changed)
    }

    pub async fn begin_revocation(
        &self,
        device: &str,
    ) -> Result<Option<Transaction<'static, Postgres>>, ApiError> {
        let mut tx = self.pool.begin().await?;
        let updated = sqlx::query("UPDATE pika_device_registry SET revoked_at = COALESCE(revoked_at, clock_timestamp()) WHERE id = $1")
            .bind(device).execute(&mut *tx).await?.rows_affected();
        Ok((updated == 1).then_some(tx))
    }

    pub async fn enroll(
        &self,
        device: &str,
        enrollment: &[u8; 32],
        credential: &[u8; 32],
    ) -> Result<(), ApiError> {
        let mut tx = self.pool.begin().await?;
        let current = sqlx::query_scalar::<_, Option<Vec<u8>>>(
            "SELECT credential_digest FROM pika_device_registry
             WHERE id = $1 AND enrollment_digest = $2 AND revoked_at IS NULL FOR UPDATE",
        )
        .bind(device)
        .bind(enrollment.as_slice())
        .fetch_optional(&mut *tx)
        .await?;
        match current {
            Some(Some(stored)) if bool::from(stored.as_slice().ct_eq(credential)) => return Ok(()),
            Some(None) => {}
            _ => return Err(ApiError::Unauthorized),
        }
        if !record_token(&mut tx, device, credential).await? {
            return Err(ApiError::Unauthorized);
        }
        sqlx::query("UPDATE pika_device_registry SET credential_digest = $2 WHERE id = $1")
            .bind(device)
            .bind(credential.as_slice())
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn authorize(
        &self,
        device: &str,
        credential: &[u8; 32],
    ) -> Result<DeviceAccess, ApiError> {
        let mut lock = self.pool.begin().await?;
        let (projects, profiles, capacity) = sqlx::query_as::<_, (Vec<String>, Vec<String>, i32)>(
            "SELECT projects, profiles, capacity FROM pika_device_registry
             WHERE id = $1 AND credential_digest = $2 AND revoked_at IS NULL FOR SHARE",
        )
        .bind(device)
        .bind(credential.as_slice())
        .fetch_optional(&mut *lock)
        .await?
        .ok_or(ApiError::Unauthorized)?;
        Ok(DeviceAccess {
            grant: DeviceGrant {
                projects,
                profiles,
                capacity,
            },
            _lock: lock,
        })
    }
}

async fn record_token(
    tx: &mut Transaction<'_, Postgres>,
    device: &str,
    digest: &[u8; 32],
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("INSERT INTO pika_device_issued_tokens (digest, device) VALUES ($1, $2) ON CONFLICT DO NOTHING")
        .bind(digest.as_slice()).bind(device).execute(&mut **tx).await?;
    Ok(result.rows_affected() == 1)
}
