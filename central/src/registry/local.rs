use super::{Registry, record_token};
use crate::{StartupError, digest};
use serde::{Deserialize, Serialize};
use sqlx::{Postgres, Transaction};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    net::SocketAddr,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::Path,
};

#[derive(Serialize, Deserialize)]
struct Identity {
    origin: String,
    device: String,
    token: String,
}

pub(crate) struct LocalDevice {
    id: String,
    credential: [u8; 32],
}

fn random_token() -> Result<String, StartupError> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| "local Device token generation failed")?;
    Ok(hex::encode(bytes))
}

fn save_once(path: &Path, data: &[u8]) -> Result<(), StartupError> {
    let scratch = path.with_extension(random_token()?);
    let mut file = OpenOptions::new()
        .create_new(true)
        .mode(0o600)
        .write(true)
        .open(&scratch)?;
    let result = (|| {
        file.write_all(data)?;
        file.sync_all()?;
        match fs::hard_link(&scratch, path) {
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
            result => result,
        }
    })();
    fs::remove_file(scratch)?;
    result?;
    Ok(())
}

fn identity(dir: &Path, address: SocketAddr) -> Result<Identity, StartupError> {
    if !dir.is_absolute() {
        return Err("local Device state requires an absolute path".into());
    }
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    let metadata = dir.symlink_metadata()?;
    if !metadata.is_dir() || metadata.permissions().mode() & 0o077 != 0 {
        return Err("local Device state directory must be private".into());
    }
    let path = dir.join("identity.json");
    let origin = format!("http://{address}");
    if !path.try_exists()? {
        let new = Identity {
            origin: origin.clone(),
            device: format!("local-{}", &random_token()?[..12]),
            token: random_token()?,
        };
        save_once(&path, &serde_json::to_vec(&new)?)?;
    }
    let metadata = path.symlink_metadata()?;
    if !metadata.is_file() || metadata.permissions().mode() & 0o077 != 0 || metadata.len() > 4096 {
        return Err("invalid or unprotected local Device identity".into());
    }
    let identity: Identity = serde_json::from_slice(&fs::read(path)?)?;
    if identity.origin != origin
        || !identity.device.starts_with("local-")
        || crate::check_identifier(&identity.device).is_err()
    {
        return Err("local Device identity does not match this server".into());
    }
    Ok(identity)
}

impl LocalDevice {
    pub(crate) async fn register(
        registry: &Registry,
        dir: &Path,
        address: SocketAddr,
    ) -> Result<Self, StartupError> {
        let identity = identity(dir, address)?;
        let credential = digest(&identity.token).ok_or("invalid local Device credential")?;
        let id = identity.device;
        let mut tx = registry.pool.begin().await?;
        let enrollment = digest(&random_token()?).ok_or("invalid local enrollment")?;
        let created = sqlx::query(
            "INSERT INTO pika_device_registry (id,enrollment_digest,credential_digest,projects,profiles,capacity,local_device)
             VALUES ($1,$2,$3,ARRAY(SELECT id FROM pika_projects ORDER BY id),ARRAY['correctness','orchestrator','tests'],1,true)
             ON CONFLICT (id) DO NOTHING",
        )
        .bind(&id)
        .bind(enrollment.as_slice())
        .bind(credential.as_slice())
        .execute(&mut *tx)
        .await?
        .rows_affected() == 1;
        if created {
            for token in [&enrollment, &credential] {
                if !record_token(&mut tx, &id, token).await? {
                    return Err("local Device credential already issued".into());
                }
            }
            sqlx::query(
                "INSERT INTO pika_device_setup_status(device,runtime_mode,runtime_reported_at)
                VALUES ($1,'enrollment_only',clock_timestamp())",
            )
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        } else {
            let matches = sqlx::query_scalar::<_, bool>(
                "SELECT local_device AND credential_digest IS NOT DISTINCT FROM $2
                FROM pika_device_registry WHERE id=$1 FOR UPDATE",
            )
            .bind(&id)
            .bind(credential.as_slice())
            .fetch_one(&mut *tx)
            .await?;
            if !matches {
                return Err("local Device identity conflicts with an existing grant".into());
            }
            sqlx::query("UPDATE pika_device_registry SET projects=ARRAY(SELECT id FROM pika_projects ORDER BY id),
                    grant_version=grant_version+1
                WHERE id=$1 AND revoked_at IS NULL AND projects IS DISTINCT FROM ARRAY(SELECT id FROM pika_projects ORDER BY id)")
                .bind(&id).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        let marker = dir.join("enrolled");
        if !marker.try_exists()? {
            save_once(&marker, b"")?;
        }
        Ok(Self { id, credential })
    }

    pub(crate) async fn grant_project(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        project: &str,
    ) -> Result<(), sqlx::Error> {
        sqlx::query("UPDATE pika_device_registry SET projects=ARRAY(SELECT p FROM unnest(array_append(projects,$1)) p ORDER BY p), grant_version=grant_version+1
            WHERE id=$2 AND local_device AND credential_digest=$3 AND revoked_at IS NULL AND NOT ($1=ANY(projects))")
            .bind(project).bind(&self.id).bind(self.credential.as_slice()).execute(&mut **tx).await?;
        Ok(())
    }

    pub(crate) async fn profile(
        &self,
        registry: &Registry,
    ) -> Result<serde_json::Value, sqlx::Error> {
        let enrolled = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT FROM pika_device_registry
            WHERE id=$1 AND local_device AND credential_digest=$2 AND revoked_at IS NULL)",
        )
        .bind(&self.id)
        .bind(self.credential.as_slice())
        .fetch_one(&registry.pool)
        .await?;
        Ok(serde_json::json!({"id":self.id,"status":if enrolled{"enrolled"}else{"revoked"}}))
    }
}
