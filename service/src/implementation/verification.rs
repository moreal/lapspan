use super::{
    Cancellation, Outcome, Store, command, digest, git_process, list, string, unix_ms, valid_id,
    verify_candidate,
};
use crate::cancellation::VerificationOutcome;
use serde_json::{Value, json};
use std::env;
use std::fs;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use super::verification_sandbox;

struct Check {
    id: String,
    argv: Vec<String>,
    timeout_ms: u64,
    runtime_paths: Vec<PathBuf>,
}

pub(crate) struct Policy {
    checks: Vec<Check>,
    linux_runner: Option<PathBuf>,
    sha: String,
}

impl Policy {
    pub(crate) fn configured() -> Outcome<Self> {
        let configured = match env::var("PIKA_IMPLEMENTATION_CHECKS") {
            Ok(value) if value.len() <= 64 * 1024 => serde_json::from_str::<Vec<Value>>(&value)?,
            Err(env::VarError::NotPresent) => Vec::new(),
            _ => return Err("Invalid PIKA_IMPLEMENTATION_CHECKS".into()),
        };
        if configured.len() > 16 {
            return Err("At most 16 required implementation checks may be configured".into());
        }
        let mut checks = Vec::<Check>::new();
        for raw in &configured {
            let id = string(raw, "id")?;
            if !valid_id(&id) || checks.iter().any(|check| check.id == id) {
                return Err("Each implementation check requires a unique ID".into());
            }
            let argv: Vec<String> = serde_json::from_value(raw["argv"].clone())?;
            if argv.len() > 32
                || !argv
                    .first()
                    .is_some_and(|path| Path::new(path).is_absolute())
                || argv.iter().any(|arg| arg.contains('\0'))
            {
                return Err(
                    "Implementation check argv requires an absolute executable path".into(),
                );
            }
            let timeout_ms = raw["timeoutMs"]
                .as_u64()
                .filter(|timeout| (1..=300_000).contains(timeout))
                .ok_or("Implementation check timeout must be between 1 and 300000 ms")?;
            let runtime_paths: Vec<PathBuf> = raw
                .get("runtimePaths")
                .map(|value| serde_json::from_value(value.clone()))
                .transpose()?
                .unwrap_or_default();
            if runtime_paths.len() > 500 || runtime_paths.iter().any(|path| !path.is_absolute()) {
                return Err("Implementation check runtime paths must be absolute".into());
            }
            if raw.as_object().is_none_or(|fields| {
                fields.keys().any(|key| {
                    !matches!(key.as_str(), "id" | "argv" | "timeoutMs" | "runtimePaths")
                })
            }) {
                return Err("Unknown implementation check setting".into());
            }
            checks.push(Check {
                id,
                argv,
                timeout_ms,
                runtime_paths,
            });
        }
        let linux_runner = if cfg!(target_os = "linux") && !checks.is_empty() {
            Some(PathBuf::from(env::var("PIKA_BWRAP").map_err(
                |_| "Required implementation checks need PIKA_BWRAP on Linux",
            )?))
        } else {
            None
        };
        let executables = checks
            .iter()
            .map(|check| executable_identity(Path::new(&check.argv[0]), cfg!(target_os = "linux")))
            .collect::<Outcome<Vec<_>>>()?;
        let linux_runner_identity = linux_runner
            .as_deref()
            .map(|path| executable_identity(path, false))
            .transpose()?;
        let sha = digest(
            &json!({"checks":configured,"executables":executables,
            "linuxRunner":linux_runner,"linuxRunnerIdentity":linux_runner_identity})
            .to_string(),
        )?;
        Ok(Self {
            checks,
            linux_runner,
            sha,
        })
    }

    pub(crate) fn initial(&self) -> Value {
        let required = self
            .checks
            .iter()
            .map(|check| &check.id)
            .collect::<Vec<_>>();
        json!({"policySha256":self.sha,"requiredChecks":required,"checks":[]})
    }

    fn latest(&self, run: &Value) -> Outcome<Vec<Option<Value>>> {
        let mut latest: Vec<Option<Value>> = vec![None; self.checks.len()];
        let saved = &run["implementationVerification"];
        if saved.is_null() && self.checks.is_empty() {
            return Ok(latest);
        }
        let initial = self.initial();
        if saved["policySha256"] != initial["policySha256"]
            || saved["requiredChecks"] != initial["requiredChecks"]
        {
            return Err(
                "The required implementation verification policy changed after submission".into(),
            );
        }
        let mut next_attempt = vec![1; self.checks.len()];
        for evidence in list(saved, "checks")? {
            let index = self
                .checks
                .iter()
                .position(|check| evidence["id"] == check.id)
                .ok_or("Unknown saved implementation check")?;
            if ["revision", "resultTree", "patchSha256"]
                .iter()
                .any(|key| evidence[*key] != run[*key])
                || evidence["attempt"] != next_attempt[index]
                || evidence["startedAtMs"].as_u64().is_none()
                || !matches!(
                    evidence["status"].as_str(),
                    Some("running" | "interrupted" | "passed" | "failed" | "timed_out")
                )
                || (matches!(
                    evidence["status"].as_str(),
                    Some("passed" | "failed" | "timed_out")
                ) && evidence["durationMs"].as_u64().is_none())
                || latest[index]
                    .as_ref()
                    .is_some_and(|previous| previous["status"] != "interrupted")
            {
                return Err("Invalid verification evidence for the saved candidate".into());
            }
            next_attempt[index] += 1;
            latest[index] = Some(evidence.clone());
        }
        Ok(latest)
    }

    pub(super) fn require_passed(&self, run: &Value) -> Outcome<()> {
        if !self.latest(run)?.iter().all(|entry| {
            entry
                .as_ref()
                .is_some_and(|entry| entry["status"] == "passed")
        }) {
            return Err("The reviewed candidate is missing passing required verification".into());
        }
        Ok(())
    }

    pub(super) fn execute(
        &self,
        database: &dyn Store,
        id: &str,
        root: &Path,
        work: &Path,
        run: &mut Value,
        cancellation: &Cancellation,
    ) -> Outcome<()> {
        if run["implementationVerification"].is_null() && !self.checks.is_empty() {
            run["implementationVerification"] = self.initial();
            database.save_run(id, "delegated", run)?;
        }
        let latest = self.latest(run)?;
        for (check, previous) in self.checks.iter().zip(latest) {
            cancellation.check()?;
            let mut number = 1;
            if let Some(previous) = previous {
                match previous["status"].as_str() {
                    Some("passed") => continue,
                    Some("failed" | "timed_out") => {
                        return Err(
                            format!("Required verification {} did not pass", check.id).into()
                        );
                    }
                    Some("running") => {
                        let active = attempts(run)?
                            .iter_mut()
                            .find(|entry| {
                                entry["id"] == check.id && entry["attempt"] == previous["attempt"]
                            })
                            .ok_or("Missing active verification attempt")?;
                        active["status"] = json!("interrupted");
                        database.save_run(id, "delegated", run)?;
                    }
                    Some("interrupted") => {}
                    _ => unreachable!(),
                }
                number = previous["attempt"]
                    .as_u64()
                    .ok_or("Invalid verification attempt number")?
                    + 1;
            }
            let start = unix_ms()?;
            let current = json!({"id":check.id,"status":"running","attempt":number,"startedAtMs":start,
                "revision":run["revision"],"resultTree":run["resultTree"],"patchSha256":run["patchSha256"]});
            attempts(run)?.push(current);
            database.save_run(id, "delegated", run)?;
            let clock = Instant::now();
            let result = self.run_check(check, root, work, run, cancellation);
            let duration_ms: u64 = clock.elapsed().as_millis().try_into()?;
            cancellation.check()?;
            let status = match result {
                Ok(VerificationOutcome::Passed) => "passed",
                Ok(VerificationOutcome::TimedOut) => "timed_out",
                Ok(VerificationOutcome::Failed) | Err(_) => "failed",
            };
            let evidence = attempts(run)?
                .last_mut()
                .ok_or("Missing active verification attempt")?;
            evidence["status"] = json!(status);
            evidence["durationMs"] = json!(duration_ms);
            database.save_run(id, "delegated", run)?;
            if status != "passed" {
                return Err(format!("Required verification {} did not pass", check.id).into());
            }
        }
        self.require_passed(run)
    }

    fn run_check(
        &self,
        check: &Check,
        root: &Path,
        work: &Path,
        run: &Value,
        cancellation: &Cancellation,
    ) -> Outcome<VerificationOutcome> {
        let directory = work.join(format!("check-{}", check.id));
        fs::DirBuilder::new().mode(0o700).create(&directory)?;
        let revision = string(run, "revision")?;
        verify_candidate(root, &directory, &revision, run, cancellation)?;
        let worktree = directory.join("worktree");
        fs::DirBuilder::new().mode(0o700).create(&worktree)?;
        let export = worktree
            .to_str()
            .ok_or("Invalid verification worktree path")?;
        cancellation.command(
            git_process(
                &directory.join("candidate"),
                &["checkout-index", "--all", &format!("--prefix={export}/")],
            ),
            b"",
        )?;
        let scratch = directory.join("scratch");
        fs::DirBuilder::new().mode(0o700).create(&scratch)?;
        let process = verification_sandbox::command(
            &worktree,
            &scratch,
            &check.argv,
            &check.runtime_paths,
            self.linux_runner.as_deref(),
        )?;
        cancellation.verification(process, Duration::from_millis(check.timeout_ms))
    }
}

fn attempts(run: &mut Value) -> Outcome<&mut Vec<Value>> {
    run["implementationVerification"]["checks"]
        .as_array_mut()
        .ok_or_else(|| "Invalid verification attempt history".into())
}

fn executable_identity(path: &Path, allow_symlink: bool) -> Outcome<Value> {
    let resolved = path.canonicalize()?;
    if !path.is_absolute() || (!allow_symlink && resolved != path) || !resolved.is_file() {
        return Err("Verification requires a canonical absolute executable".into());
    }
    let mut process = Command::new("/usr/bin/shasum");
    process.args(["-a", "256", "--"]).arg(&resolved);
    let output = command(process, b"")?;
    let sha = output
        .split_whitespace()
        .next()
        .ok_or("Missing verification executable digest")?;
    Ok(json!({"path":resolved,"sha256":sha}))
}
