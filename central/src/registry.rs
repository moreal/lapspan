use axum::{
    Json as ResponseJson,
    extract::{Path, State},
    http::{HeaderMap, header},
    response::IntoResponse,
};
use pika_pi_queue::Queue;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{PgPool, Postgres, Transaction, types::Json};
use std::{collections::BTreeMap, time::Duration};
use subtle::ConstantTimeEq;

use crate::{ApiError, Central, Reply, check_identifier, workspace};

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
    lock: Transaction<'static, Postgres>,
}

impl DeviceAccess {
    pub async fn record_worker(
        &mut self,
        device: &str,
        worker: &str,
        profiles: &BTreeMap<String, Vec<String>>,
    ) -> Result<(), ApiError> {
        sqlx::query(
            "INSERT INTO pika_device_workers (device,worker,profile_capabilities) VALUES ($1,$2,$3)
             ON CONFLICT (device,worker) DO UPDATE SET
                profile_capabilities=EXCLUDED.profile_capabilities,last_seen_at=EXCLUDED.last_seen_at
             WHERE pika_device_workers.last_seen_at <= EXCLUDED.last_seen_at",
        )
        .bind(device)
        .bind(worker)
        .bind(Json(profiles))
        .execute(&mut *self.lock)
        .await?;
        sqlx::query(
            "DELETE FROM pika_device_workers WHERE device=$1 AND worker IN (
                SELECT worker FROM pika_device_workers WHERE device=$1
                ORDER BY last_seen_at DESC, worker OFFSET 256
             )",
        )
        .bind(device)
        .execute(&mut *self.lock)
        .await?;
        Ok(())
    }

    pub async fn renew_worker(&mut self, device: &str, worker: &str) -> Result<(), ApiError> {
        sqlx::query("UPDATE pika_device_workers SET last_seen_at=GREATEST(last_seen_at,clock_timestamp()) WHERE device=$1 AND worker=$2")
            .bind(device).bind(worker).execute(&mut *self.lock).await?;
        Ok(())
    }

    pub async fn commit(self) -> Result<(), ApiError> {
        self.lock.commit().await?;
        Ok(())
    }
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
        for (version, migration) in [
            (1, include_str!("../migrations/001_device_registry.sql")),
            (2, include_str!("../migrations/002_device_workers.sql")),
            (
                3,
                include_str!("../migrations/003_device_grant_version.sql"),
            ),
        ] {
            let pending = sqlx::query(
                "INSERT INTO pika_device_migrations VALUES ($1) ON CONFLICT DO NOTHING",
            )
            .bind(version)
            .execute(&mut *tx)
            .await?
            .rows_affected()
                == 1;
            if pending {
                sqlx::raw_sql(migration).execute(&mut *tx).await?;
            }
        }
        tx.commit().await?;
        Ok(Self { pool })
    }

    pub async fn workers(&self, device: &str) -> Result<Value, ApiError> {
        let Json(snapshot) = sqlx::query_scalar::<_, Json<Value>>(
            "SELECT jsonb_build_object('device',d.id,'capacity',d.capacity,
                'enrolled', d.credential_digest IS NOT NULL AND d.revoked_at IS NULL,
                'workers',COALESCE((SELECT jsonb_agg(jsonb_build_object('worker',worker,
                    'profile_capabilities',profile_capabilities,
                    'last_seen_at_ms',(extract(epoch FROM last_seen_at)*1000)::bigint) ORDER BY worker)
                FROM pika_device_workers WHERE device=d.id),'[]'::jsonb))
             FROM pika_device_registry d WHERE d.id=$1",
        )
        .bind(device)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(ApiError::NotFound)?;
        Ok(snapshot)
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
                 credential_digest = NULL, revoked_at = NULL, grant_version = registry.grant_version + 1
             WHERE registry.revoked_at IS NOT NULL",
        ).bind(device).bind(enrollment.as_slice()).bind(&grant.projects).bind(&grant.profiles).bind(grant.capacity)
            .execute(&mut *tx).await?.rows_affected() == 1;
        if changed {
            if !record_token(&mut tx, device, enrollment).await? {
                return Err(ApiError::Conflict);
            }
            sqlx::query("DELETE FROM pika_device_workers WHERE device=$1")
                .bind(device)
                .execute(&mut *tx)
                .await?;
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

    pub async fn replace_enrollment_token(
        &self,
        device: &str,
        expected_version: i32,
        enrollment: &[u8; 32],
    ) -> Result<(), ApiError> {
        let mut tx = self.pool.begin().await?;
        let (version, pending, same_token) = sqlx::query_as::<_, (i32, bool, bool)>(
            "SELECT grant_version, credential_digest IS NULL AND revoked_at IS NULL, enrollment_digest = $2
             FROM pika_device_registry WHERE id = $1 FOR UPDATE",
        )
        .bind(device)
        .bind(enrollment.as_slice())
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(ApiError::DeviceGrantChanged)?;

        if !pending {
            return Err(ApiError::DeviceEnrollmentClosed);
        }
        if version != expected_version {
            if expected_version.checked_add(1) == Some(version) && same_token {
                return Ok(());
            }
            return Err(ApiError::DeviceGrantChanged);
        }
        if !record_token(&mut tx, device, enrollment).await? {
            return Err(ApiError::Conflict);
        }
        sqlx::query(
            "UPDATE pika_device_registry SET enrollment_digest = $2, grant_version = grant_version + 1 WHERE id = $1",
        )
        .bind(device)
        .bind(enrollment.as_slice())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn begin_revocation(
        &self,
        device: &str,
        expected_grant_version: Option<i32>,
    ) -> Result<Option<Transaction<'static, Postgres>>, ApiError> {
        let mut tx = self.pool.begin().await?;
        let updated = sqlx::query(
            "UPDATE pika_device_registry SET revoked_at = COALESCE(revoked_at, clock_timestamp())
             WHERE id = $1 AND ($2::integer IS NULL OR grant_version = $2)",
        )
        .bind(device)
        .bind(expected_grant_version)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if updated == 0 && expected_grant_version.is_some() {
            return Err(ApiError::DeviceGrantChanged);
        }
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
            lock,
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

const MIN_WORKER_STALENESS_MS: i64 = 3_000;

fn worker_staleness_ms(ttl: Duration) -> i64 {
    (ttl.as_millis() as i64).max(MIN_WORKER_STALENESS_MS)
}

impl Registry {
    pub async fn online_worker_profiles(
        &self,
        project: &str,
        ttl: Duration,
    ) -> Result<Vec<BTreeMap<String, Vec<String>>>, ApiError> {
        let profiles = sqlx::query_scalar::<_, Json<BTreeMap<String, Vec<String>>>>(
            "SELECT w.profile_capabilities FROM pika_device_workers w
             JOIN pika_device_registry d ON d.id = w.device
             WHERE $1 = ANY(d.projects) AND d.revoked_at IS NULL
               AND d.credential_digest IS NOT NULL
               AND w.last_seen_at > statement_timestamp() - $2 * interval '1 millisecond'",
        )
        .bind(project)
        .bind(worker_staleness_ms(ttl))
        .fetch_all(&self.pool)
        .await?;
        Ok(profiles
            .into_iter()
            .map(|Json(profiles)| profiles)
            .collect())
    }
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum WorkerStatus {
    Online,
    Stale,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerPresence {
    id: String,
    status: WorkerStatus,
    #[serde(skip_deserializing)]
    active: bool,
    last_seen_at_ms: i64,
    profile_capabilities: BTreeMap<String, Vec<String>>,
}

pub(super) async fn project_devices<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    workspace::require_project(central.reviews.pool(), &project).await?;
    let stale_after_ms = worker_staleness_ms(central.ttl);
    let devices = sqlx::query_as::<_, (String, i32, i32, Vec<String>, bool, bool, Json<Vec<WorkerPresence>>)>(
        "SELECT d.id,d.capacity,d.grant_version,d.profiles,d.credential_digest IS NOT NULL,d.revoked_at IS NOT NULL,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('id',w.worker,
                'status',CASE WHEN d.revoked_at IS NULL
                    AND w.last_seen_at > statement_timestamp() - $2 * interval '1 millisecond'
                    THEN 'online' ELSE 'stale' END,
                'lastSeenAtMs',(extract(epoch FROM w.last_seen_at)*1000)::bigint,
                'profileCapabilities',w.profile_capabilities) ORDER BY w.worker)
              FROM pika_device_workers w WHERE w.device=d.id),'[]'::jsonb)
         FROM pika_device_registry d WHERE $1=ANY(d.projects) ORDER BY d.id",
    )
    .bind(&project)
    .bind(stale_after_ms)
    .fetch_all(&central.registry.pool)
    .await?;
    let ids: Vec<_> = devices.iter().map(|row| row.0.as_str()).collect();
    let mut occupied = BTreeMap::<String, BTreeMap<String, bool>>::new();
    for (device, worker, in_project) in central.queue.active_workers(&ids, &project).await? {
        occupied
            .entry(device)
            .or_default()
            .insert(worker, in_project);
    }
    let mut result = Vec::with_capacity(devices.len());
    for (id, capacity, grant_version, profiles, enrolled, revoked, Json(mut workers)) in devices {
        let active = occupied.remove(&id).unwrap_or_default();
        let mut online = 0;
        let mut idle = 0;
        for worker in &mut workers {
            let lease = active.get(&worker.id);
            worker.active = lease == Some(&true);
            if worker.status == WorkerStatus::Online {
                online += 1;
                idle += i32::from(lease.is_none());
            }
        }
        let status = if revoked {
            "revoked"
        } else if !enrolled {
            "pending"
        } else if online == 0 {
            "disconnected"
        } else {
            "online"
        };
        let active_slots = active.len() as i32;
        let available_slots = if status == "online" {
            idle.min((capacity - active_slots).max(0))
        } else {
            0
        };
        result.push(serde_json::json!({"id":id,"status":status,"capacity":capacity,"grantVersion":grant_version,"profiles":profiles,"activeSlots":active_slots,
            "availableSlots":available_slots,"workers":workers}));
    }
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        ResponseJson(serde_json::json!({"devices":result,"staleAfterMs":stale_after_ms})),
    )
        .into_response())
}
