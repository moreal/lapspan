use super::central::{self, Central};
use super::client::CallError;
use super::model_keys::ModelKeys;
use super::{
    ARTIFACT_LIMIT, ARTIFACTS_LIMIT, Config, CreateRequest, ExternalAgent, MAX_ARTIFACTS,
    PATCH_LIMIT, RESULT_LIMIT, Record, RemoteStatus, Timing, write_private,
};
use crate::storage::Store;
use crate::{Outcome, unix_ms};
use lapspan_domain::external_agent::{
    Action, CREATE_REPLAY_MS, FollowUp, Reply, Step, cleanup_retry_ms,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::cell::Cell;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

const SETTLE_ATTEMPTS: u32 = 5;
const STOP_ATTEMPTS: u32 = 3;
const COST_INTERVAL_MS: u64 = 30_000;
const MAX_REPLIES: usize = 100;
const REPLY_CHARS: usize = 2_000;
const DELETION_POLL_MS: u64 = 5_000;
const HOME: &str = "/home/user/lapspan";

const PREPARE: &str = r#"set -eu
cd "$HOME/lapspan"
rm -rf repo result.json result.patch artifacts
git clone -q -b lapspan-base base.bundle repo
cd repo
git remote remove origin
[ "$(git rev-parse HEAD)" = "@COMMIT@" ]
if [ -f ../handoff.patch ]; then git apply --index ../handoff.patch; fi
mkdir ../artifacts"#;

const COLLECT: &str = r#"set -eu
cd "$HOME/lapspan"
[ -f result.json ] && [ ! -L result.json ] && [ "$(wc -c < result.json)" -le @RESULT_LIMIT@ ] || exit 1
cd repo
git -c core.fsmonitor=false -c core.hooksPath=/dev/null add --all -- .
git -c core.fsmonitor=false diff --cached --binary --no-ext-diff --no-textconv --no-color "@COMMIT@" -- > ../result.patch
[ "$(wc -c < ../result.patch)" -le @PATCH_LIMIT@ ]
if [ -d ../artifacts ] && [ ! -L ../artifacts ]; then find ../artifacts -mindepth 1 -maxdepth 1 -type f -printf '%s %f\n'; fi"#;

pub(crate) struct Driver {
    agent: Box<dyn ExternalAgent>,
    keys: ModelKeys,
    timing: Timing,
    state: PathBuf,
    instance: String,
    central: Option<Central>,
    local_test: bool,
    report_after_ms: Cell<u64>,
}

enum Progress {
    Reply(Reply),
    Wait(u64),
    Failed(Reply, CallError),
}

impl From<CallError> for Progress {
    fn from(error: CallError) -> Self {
        let reply = match &error {
            CallError::Rejected { status: 404, .. } => Reply::Absent,
            CallError::Rejected { .. } => Reply::Refused,
            CallError::NotSent { .. } => Reply::NotSent,
            CallError::Unknown { .. } => Reply::Unknown,
        };
        Self::Failed(reply, error)
    }
}

fn retry(error: CallError) -> Progress {
    match Progress::from(error) {
        Progress::Failed(Reply::Refused | Reply::Absent, error) => {
            Progress::Failed(Reply::Unknown, error)
        }
        progress => progress,
    }
}

fn retry_unless_missing(error: CallError) -> Progress {
    if error.missing() {
        Progress::Reply(Reply::Absent)
    } else {
        retry(error)
    }
}

fn refused(code: &str) -> Progress {
    Progress::Failed(
        Reply::Refused,
        CallError::Rejected {
            status: 0,
            code: code.into(),
        },
    )
}

impl Driver {
    pub(crate) fn new(config: &Config, state: PathBuf, instance: String) -> Outcome<Self> {
        let local_test = config.local_test();
        let central = Central::configured(&config.settings.project, &instance)?;
        if central.is_none() && !local_test {
            return Err("External agents need the implementation model gateway to reserve a budget in Central.".into());
        }
        Ok(Self {
            central,
            local_test,
            report_after_ms: Cell::new(0),
            agent: config.agent()?,
            keys: config.keys()?,
            timing: config.settings.timing,
            state,
            instance,
        })
    }

    pub(crate) fn interval(&self) -> Duration {
        Duration::from_millis(self.timing.poll_ms)
    }

    pub(crate) fn recover(&self, database: &dyn Store) -> Outcome<()> {
        for (record, _) in open(database)? {
            let mut recovered = record;
            recovered.session = recovered.session.recover();
            self.save(database, &mut recovered)?;
            for follow_up in database.external_follow_ups(&recovered.run_id)? {
                let state: FollowUp = serde_json::from_value(follow_up["state"].clone())?;
                if state.recover() != state {
                    set_follow_up(database, &recovered, &follow_up, state.recover())?;
                }
            }
        }
        Ok(())
    }

    pub(crate) fn tick(&self, database: &dyn Store) -> Outcome<bool> {
        let mut released = false;
        let mut occupied = open(database)?
            .iter()
            .any(|(record, _)| record.session.step != Step::Reserving);
        for (mut record, phase) in open(database)? {
            if phase != "delegated" && record.session.outcome.is_none() {
                record.session = record.session.cancel();
                self.save(database, &mut record)?;
            }
            if record.session.step == Step::Reserving {
                if occupied {
                    continue;
                }
                occupied = true;
            }
            if let Err(error) = self.advance(database, &mut record) {
                eprintln!("external session {}: {error}", record.id);
            }
            if record.session.step == Step::Released {
                self.discard_secrets(&record);
                released = true;
            }
        }
        if let Some(central) = &self.central {
            self.report(database, central)?;
        }
        Ok(released)
    }

    fn report(&self, database: &dyn Store, central: &Central) -> Outcome<()> {
        if unix_ms()? < self.report_after_ms.get() {
            return Ok(());
        }
        for row in database.unreported_external_sessions()? {
            let record: Record = serde_json::from_value(row["record"].clone())?;
            let revision = row["revision"].as_i64().unwrap_or(0) + 1;
            let Some(request) = central::request_id(&record.run_id) else {
                continue;
            };
            if !record.session.reserved {
                if record.session.step == Step::Released {
                    database.save_external_report(&record.id, revision, "", true)?;
                }
                continue;
            }
            if record.session.step == Step::Reserving {
                continue;
            }
            let report = record.report(&database.external_follow_ups(&record.run_id)?)?;
            let digest = format!("{:x}", Sha256::digest(serde_json::to_vec(&report)?));
            if row["digest"] == digest {
                continue;
            }
            database.save_external_report(&record.id, revision, "", false)?;
            match central.report(&record.id, request, revision, &report) {
                Ok(()) => {
                    database.save_external_report(
                        &record.id,
                        revision,
                        &digest,
                        report.released(),
                    )?;
                }
                Err(error) if error.missing() => {
                    database.save_external_report(
                        &record.id,
                        revision,
                        &digest,
                        report.released(),
                    )?;
                }
                Err(error) => {
                    eprintln!("external session {} report: {}", record.id, error.code());
                    self.report_after_ms
                        .set(unix_ms()? + self.timing.poll_ms * 4);
                    break;
                }
            }
        }
        Ok(())
    }

    fn reserve(&self, record: &Record) -> Outcome<Progress> {
        let (Some(central), Some(request)) = (&self.central, central::request_id(&record.run_id))
        else {
            return Ok(if self.local_test {
                Progress::Reply(Reply::Done)
            } else {
                refused("reservation_required")
            });
        };
        Ok(
            match central.reserve(&record.id, request, &record.report(&[])?) {
                Ok(()) => Progress::Reply(Reply::Done),
                Err(CallError::Rejected { status: 402, .. }) => Progress::Reply(Reply::OverBudget),
                Err(error) if error.missing() => refused(error.code()),
                Err(error) => error.into(),
            },
        )
    }

    fn save(&self, database: &dyn Store, record: &mut Record) -> Outcome<()> {
        if record.session.step == Step::Released && record.released_at_ms.is_none() {
            record.released_at_ms = Some(unix_ms()?);
        }
        database.save_external_session(&record.id, &record.step(), &serde_json::to_value(&*record)?)
    }

    fn advance(&self, database: &dyn Store, record: &mut Record) -> Outcome<()> {
        if unix_ms()? < record.retry_at_ms {
            return Ok(());
        }
        while let Some(action) = record.session.next() {
            if record.session.outcome.is_none()
                && database.load_run(&record.run_id)?["phase"] != "delegated"
            {
                record.session = record.session.cancel();
                self.save(database, record)?;
                continue;
            }
            let step = record.session.step;
            let begun = record.session.begin();
            if begun != record.session {
                record.session = begun;
                if matches!(action, Action::CreateKey | Action::CreateSandbox) {
                    record.requested_at_ms = Some(unix_ms()?);
                }
                self.save(database, record)?;
            }
            if action == Action::PollPrompt {
                self.deliver_follow_up(database, record)?;
            }
            let progress = self.perform(record, action)?;
            let now = unix_ms()?;
            let wait = match progress {
                Progress::Reply(reply) => {
                    record.session = finish(record, action, reply)?;
                    record.failures = 0;
                    record.retry_at_ms = 0;
                    record.last_error = None;
                    false
                }
                Progress::Wait(delay) => {
                    record.retry_at_ms = now + delay;
                    true
                }
                Progress::Failed(reply, error) => {
                    let before = record.session;
                    record.session = finish(record, action, reply)?;
                    record.last_error = Some(error.code().to_owned());
                    if before.outcome.is_none() && record.session.outcome.is_some() {
                        record.outcome_code = record.last_error.take();
                    }
                    if reply != Reply::NotSent && record.session.next() != before.next() {
                        record.failures = 0;
                        record.retry_at_ms = 0;
                        false
                    } else {
                        let delay = cleanup_retry_ms(record.failures).min(self.timing.retry_ms);
                        let asked = match error {
                            CallError::NotSent {
                                delay: Some(delay), ..
                            } => u64::try_from(delay.as_millis())?.min(60 * 60 * 1_000),
                            _ => 0,
                        };
                        record.failures = record.failures.saturating_add(1);
                        record.retry_at_ms = now + delay.max(asked);
                        true
                    }
                }
            };
            if wait && self.expired(record, now) {
                record.session = record.session.deadline_passed();
                record.failures = 0;
                record.retry_at_ms = 0;
            }
            if record.session.step != step {
                record.step_since_ms = now;
            }
            self.save(database, record)?;
            if record.session.outcome.is_some() {
                self.drop_follow_ups(database, record)?;
            }
            if wait && record.retry_at_ms > 0 {
                break;
            }
        }
        Ok(())
    }

    fn expired(&self, record: &Record, now: u64) -> bool {
        if record.session.outcome.is_some() || record.session.step == Step::Reserving {
            return false;
        }
        match (record.session.step, record.deadline_at_ms) {
            (Step::Running, Some(deadline)) => now >= deadline,
            _ => now.saturating_sub(record.step_since_ms) >= self.timing.step_limit_ms,
        }
    }

    fn perform(&self, record: &mut Record, action: Action) -> Outcome<Progress> {
        let now = unix_ms()?;
        let since_request = now.saturating_sub(record.requested_at_ms.unwrap_or(0));
        let directory = record.directory(&self.state);
        let key_name = format!("lapspan-{}", record.id);
        let key_file = directory.join("model-key");
        let sandbox = record.sandbox.clone().unwrap_or_default();
        Ok(match action {
            Action::Reserve => self.reserve(record)?,
            Action::CreateKey => {
                let expires = now + record.plan.run_ms + 2 * 60 * 60 * 1_000;
                match self.keys.create(
                    &key_name,
                    record.plan.model_limit_nano_usd.0,
                    &timestamp(expires),
                ) {
                    Ok(key) => {
                        write_private(&key_file, key.secret.as_bytes())?;
                        record.key_hash = Some(key.hash);
                        Progress::Reply(Reply::Done)
                    }
                    Err(error) if error.missing() => refused(error.code()),
                    Err(error) => error.into(),
                }
            }
            Action::LocateKey => match self.keys.find(&key_name) {
                Ok(found) => match found.split_first() {
                    Some((first, extra)) => {
                        record.key_hash = Some(first.clone());
                        match extra.iter().try_for_each(|hash| self.keys.delete(hash)) {
                            Ok(()) => Progress::Reply(Reply::Done),
                            Err(error) => retry(error),
                        }
                    }
                    None => self.absent(since_request),
                },
                Err(error) => retry(error),
            },
            Action::DisableKey => match self.keys.disable(key_hash(record)?) {
                Ok(()) => Progress::Reply(Reply::Done),
                Err(error) => retry_unless_missing(error),
            },
            Action::DeleteKey => match self.keys.delete(key_hash(record)?) {
                Ok(()) => {
                    record.key_hash = None;
                    Progress::Reply(Reply::Done)
                }
                Err(error) => retry_unless_missing(error),
            },
            Action::CreateSandbox => {
                if since_request >= CREATE_REPLAY_MS {
                    return Ok(Progress::Reply(Reply::Expired));
                }
                let key = fs::read_to_string(&key_file)?;
                match self.agent.create(&CreateRequest {
                    session: &record.id,
                    instance: &self.instance,
                    model_key: &key,
                    network: &record.plan.network_hosts,
                }) {
                    Ok(sandbox) => {
                        record.sandbox = Some(sandbox);
                        Progress::Reply(Reply::Done)
                    }
                    Err(error) if error.missing() => refused(error.code()),
                    Err(error) => error.into(),
                }
            }
            Action::LocateSandbox => match self.agent.find(&record.id) {
                Ok(Some(sandbox)) => {
                    record.sandbox = Some(sandbox);
                    Progress::Reply(Reply::Done)
                }
                Ok(None) => self.absent(since_request),
                Err(error) => retry(error),
            },
            Action::Upload => {
                for name in ["base.bundle", "handoff.patch"] {
                    let path = directory.join(name);
                    if !path.exists() {
                        continue;
                    }
                    if let Err(error) =
                        self.agent
                            .write(&sandbox, &format!("{HOME}/{name}"), fs::read(path)?)
                    {
                        return Ok(error.into());
                    }
                }
                let script = PREPARE.replace("@COMMIT@", &record.bundle_commit);
                match self.agent.run(&sandbox, &script, Duration::from_secs(300)) {
                    Ok(result) if result.exit_code == Some(0) => Progress::Reply(Reply::Done),
                    Ok(_) => refused("prepare_failed"),
                    Err(error) => error.into(),
                }
            }
            Action::SendPrompt => {
                let prompt = fs::read_to_string(directory.join("prompt.md"))?;
                match self.agent.prompt(&sandbox, &prompt, &record.plan.model) {
                    Ok(sent) => {
                        record.prompt = Some(sent.prompt);
                        record.conversation = Some(sent.conversation);
                        record.started_at_ms = Some(now);
                        record.deadline_at_ms = Some(now + record.plan.run_ms);
                        Progress::Reply(Reply::Done)
                    }
                    Err(error) if error.missing() => refused(error.code()),
                    Err(error) => error.into(),
                }
            }
            Action::PollPrompt => {
                let prompt = record.prompt_ref().ok_or("The session has no prompt.")?;
                match self.agent.status(&sandbox, &prompt) {
                    Ok(RemoteStatus::Active) => {
                        self.read_model_cost(record, now);
                        Progress::Wait(self.timing.poll_ms)
                    }
                    Ok(RemoteStatus::Finished) => Progress::Reply(Reply::PromptEnded),
                    Ok(RemoteStatus::Failed) => Progress::Reply(Reply::PromptFailed),
                    Err(error) => retry_unless_missing(error),
                }
            }
            Action::Collect => self.collect(record, &sandbox)?,
            Action::StopPrompt => match self.agent.interrupt(&sandbox) {
                Ok(()) => match record
                    .prompt_ref()
                    .map(|prompt| self.agent.status(&sandbox, &prompt))
                {
                    Some(Ok(RemoteStatus::Active)) if record.failures < STOP_ATTEMPTS => {
                        Progress::Failed(
                            Reply::Unknown,
                            CallError::Unknown {
                                code: "still_running".into(),
                            },
                        )
                    }
                    _ => Progress::Reply(Reply::Done),
                },
                Err(CallError::Rejected { .. }) => Progress::Reply(Reply::Done),
                Err(_) if record.failures >= STOP_ATTEMPTS => Progress::Reply(Reply::Done),
                Err(error) => retry(error),
            },
            Action::DeleteSandbox => self.delete(record, &sandbox),
            Action::Settle => self.settle(record, now),
        })
    }

    fn absent(&self, since_request: u64) -> Progress {
        if since_request >= self.timing.absence_ms {
            Progress::Reply(Reply::Absent)
        } else {
            Progress::Wait((self.timing.absence_ms - since_request).min(self.timing.poll_ms * 2))
        }
    }

    fn delete(&self, record: &mut Record, sandbox: &str) -> Progress {
        let operation = match &record.deletion {
            Some(operation) => operation.clone(),
            None => match self.agent.delete(sandbox) {
                Ok(operation) => {
                    record.deletion = Some(operation.clone());
                    operation
                }
                Err(error) => {
                    if matches!(error, CallError::Rejected { status: 409, .. }) {
                        let _ = self.agent.halt(sandbox);
                    }
                    return retry_unless_missing(error);
                }
            },
        };
        match self.agent.deleted(&operation) {
            Ok(true) => Progress::Reply(Reply::Done),
            Ok(false) => Progress::Wait(self.timing.poll_ms.min(DELETION_POLL_MS)),
            Err(error) if error.missing() => {
                record.deletion = None;
                retry(error)
            }
            Err(error) => retry(error),
        }
    }

    fn read_model_cost(&self, record: &mut Record, now: u64) {
        if now.saturating_sub(record.cost_read_at_ms)
            < COST_INTERVAL_MS.min(self.timing.poll_ms * 6)
        {
            return;
        }
        if let Some(Ok(cost)) = record.key_hash.as_deref().map(|hash| self.keys.usage(hash)) {
            record.model_cost_nano_usd = Some(cost);
            record.cost_read_at_ms = now;
        }
    }

    fn settle(&self, record: &mut Record, now: u64) -> Progress {
        let model = match record.key_hash.as_deref() {
            Some(hash) => self.keys.usage(hash),
            None => Ok(0),
        };
        let sandbox = match record.sandbox {
            Some(_) => self.agent.cost(&record.id, record.created_at_ms, now),
            None => Ok(Some(0)),
        };
        record.model_cost_nano_usd = model.as_ref().ok().copied();
        record.sandbox_cost_nano_usd = sandbox.as_ref().ok().copied().flatten();
        let error = match (model, sandbox) {
            (Ok(_), Ok(Some(_))) => return Progress::Reply(Reply::Done),
            (Err(error), _) | (_, Err(error)) => error,
            (Ok(_), Ok(None)) => CallError::Unknown {
                code: "usage_missing".into(),
            },
        };
        if record.failures >= SETTLE_ATTEMPTS {
            return Progress::Reply(Reply::Refused);
        }
        retry(error)
    }

    fn collect(&self, record: &mut Record, sandbox: &str) -> Outcome<Progress> {
        let script = COLLECT
            .replace("@COMMIT@", &record.bundle_commit)
            .replace("@RESULT_LIMIT@", &RESULT_LIMIT.to_string())
            .replace("@PATCH_LIMIT@", &PATCH_LIMIT.to_string());
        let listing = match self.agent.run(sandbox, &script, Duration::from_secs(120)) {
            Ok(result) if result.exit_code == Some(0) => result.stdout,
            Ok(_) => return Ok(refused("result_missing")),
            Err(error) => return Ok(retry_unless_missing(error)),
        };
        let directory = record.directory(&self.state);
        let key = fs::read_to_string(directory.join("model-key"))?;
        let mut files = Vec::new();
        for (name, limit) in [("result.json", RESULT_LIMIT), ("result.patch", PATCH_LIMIT)] {
            match self.agent.read(sandbox, &format!("{HOME}/{name}")) {
                Ok(bytes) if bytes.len() > limit => return Ok(refused("result_too_large")),
                Ok(bytes) if holds(&bytes, &key) => return Ok(refused("result_holds_credential")),
                Ok(bytes) => files.push(bytes),
                Err(error) => return Ok(retry(error)),
            }
        }
        let Some((status, result, declared)) = std::str::from_utf8(&files[1])
            .ok()
            .and_then(|_| parse_result(&files[0]))
        else {
            return Ok(refused("result_malformed"));
        };
        let artifacts = match self.artifacts(record, sandbox, &listing, &declared, &key) {
            Ok(artifacts) => artifacts?,
            Err(error) => return Ok(retry(error)),
        };
        if let Some(prompt) = record.prompt_ref() {
            match self.agent.replies(sandbox, &prompt) {
                Ok(replies) => {
                    record.replies = replies
                        .into_iter()
                        .filter(|reply| !holds(reply.as_bytes(), &key))
                        .map(|reply| reply.chars().take(REPLY_CHARS).collect())
                        .take(MAX_REPLIES)
                        .collect();
                }
                Err(error) => eprintln!("external session {} replies: {}", record.id, error.code()),
            }
        }
        record.artifacts = artifacts;
        write_private(&directory.join("result.patch"), &files[1])?;
        write_private(
            &directory.join("result.json"),
            result.to_string().as_bytes(),
        )?;
        Ok(Progress::Reply(if status == "waiting" {
            Reply::Question
        } else {
            Reply::Done
        }))
    }

    fn artifacts(
        &self,
        record: &Record,
        sandbox: &str,
        listing: &str,
        declared: &[Value],
        key: &str,
    ) -> Result<Outcome<Vec<Value>>, CallError> {
        let sizes = listing
            .lines()
            .filter_map(|line| line.split_once(' '))
            .filter_map(|(size, name)| Some((name, size.parse::<usize>().ok()?)))
            .collect::<std::collections::HashMap<_, _>>();
        let directory = record.directory(&self.state).join("artifacts");
        let mut total = 0;
        let mut saved = Vec::new();
        for (index, artifact) in declared.iter().enumerate() {
            let name = artifact["name"].as_str().unwrap_or_default();
            let sha256 = artifact["sha256"].as_str().unwrap_or_default();
            let shown = if artifact_name(name) { name } else { "" };
            let mut reject =
                |reason: &str| saved.push(json!({"name":shown,"index":index,"rejected":reason}));
            if index >= MAX_ARTIFACTS {
                reject("Only 8 files are accepted.");
                continue;
            }
            if !artifact_name(name) || sha256.len() != 64 {
                reject("The file name or digest is invalid.");
                continue;
            }
            let Some(size) = sizes.get(name) else {
                reject("The file is missing or is not a regular file.");
                continue;
            };
            if *size > ARTIFACT_LIMIT || total + size > ARTIFACTS_LIMIT {
                reject("The files exceed the size limit.");
                continue;
            }
            let bytes = self
                .agent
                .read(sandbox, &format!("{HOME}/artifacts/{name}"))?;
            if format!("{:x}", Sha256::digest(&bytes)) != sha256 {
                reject("The file does not match its digest.");
                continue;
            }
            if holds(&bytes, key) {
                reject("The file holds a credential.");
                continue;
            }
            total += bytes.len();
            let written = fs::create_dir_all(&directory)
                .map_err(Into::into)
                .and_then(|()| write_private(&directory.join(name), &bytes));
            if let Err(error) = written {
                return Ok(Err(error));
            }
            saved.push(json!({"name":name,"index":index,"bytes":bytes.len(),"sha256":sha256}));
        }
        Ok(Ok(saved))
    }

    fn deliver_follow_up(&self, database: &dyn Store, record: &Record) -> Outcome<()> {
        let (Some(sandbox), Some(prompt)) = (&record.sandbox, record.prompt_ref()) else {
            return Ok(());
        };
        for follow_up in database.external_follow_ups(&record.run_id)? {
            if follow_up["state"] != json!(FollowUp::Pending) || follow_up["sessionId"] != record.id
            {
                continue;
            }
            set_follow_up(database, record, &follow_up, FollowUp::Sending)?;
            let message = follow_up["message"].as_str().unwrap_or_default();
            let state = match self.agent.follow_up(sandbox, &prompt, message) {
                Ok(state) => state,
                Err(CallError::NotSent { .. }) => FollowUp::Pending,
                Err(_) => FollowUp::Unconfirmed,
            };
            set_follow_up(database, record, &follow_up, state)?;
        }
        Ok(())
    }

    fn drop_follow_ups(&self, database: &dyn Store, record: &Record) -> Outcome<()> {
        for follow_up in database.external_follow_ups(&record.run_id)? {
            if follow_up["state"] == json!(FollowUp::Pending) && follow_up["sessionId"] == record.id
            {
                set_follow_up(database, record, &follow_up, FollowUp::NotDelivered)?;
            }
        }
        Ok(())
    }

    fn discard_secrets(&self, record: &Record) {
        let directory = record.directory(&self.state);
        for name in ["model-key", "base.bundle", "prompt.md"] {
            if let Err(error) = fs::remove_file(directory.join(name))
                && error.kind() != std::io::ErrorKind::NotFound
            {
                eprintln!(
                    "external session {}: could not remove {name}: {error}",
                    record.id
                );
            }
        }
    }
}

fn open(database: &dyn Store) -> Outcome<Vec<(Record, String)>> {
    database
        .open_external_sessions()?
        .into_iter()
        .map(|row| {
            Ok((
                serde_json::from_value(row["record"].clone())?,
                row["phase"].as_str().unwrap_or_default().to_owned(),
            ))
        })
        .collect()
}

fn finish(
    record: &Record,
    action: Action,
    reply: Reply,
) -> Outcome<lapspan_domain::external_agent::Session> {
    record.session.finish(action, reply).map_err(|unexpected| {
        format!("Unexpected reply {:?} to {:?}", unexpected.reply, action).into()
    })
}

fn key_hash(record: &Record) -> Outcome<&str> {
    Ok(record
        .key_hash
        .as_deref()
        .ok_or("The session is missing its model key hash.")?)
}

fn set_follow_up(
    database: &dyn Store,
    record: &Record,
    follow_up: &Value,
    state: FollowUp,
) -> Outcome<()> {
    let request = follow_up["requestId"].as_str().unwrap_or_default();
    database.save_external_follow_up(&record.run_id, request, &json!(state))
}

fn holds(bytes: &[u8], secret: &str) -> bool {
    bytes
        .windows(secret.len())
        .any(|window| window == secret.as_bytes())
}

fn artifact_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

fn parse_result(bytes: &[u8]) -> Option<(String, Value, Vec<Value>)> {
    let mut result: Value = serde_json::from_slice(bytes).ok()?;
    let fields = result.as_object_mut()?;
    let declared = match fields.remove("artifacts") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(artifacts)) => artifacts,
        Some(_) => return None,
    };
    if fields.len() != 4
        || !["status", "summary", "question", "reason"]
            .iter()
            .all(|field| fields.get(*field).is_some_and(Value::is_string))
    {
        return None;
    }
    let status = fields["status"].as_str()?.to_owned();
    let empty = |field: &str| {
        fields[field]
            .as_str()
            .is_some_and(|text| text.trim().is_empty())
    };
    let valid = !empty("summary")
        && match status.as_str() {
            "ready" => empty("question") && empty("reason"),
            "waiting" => !empty("question") && !empty("reason"),
            _ => false,
        };
    valid.then_some((status, result, declared))
}

fn timestamp(ms: u64) -> String {
    let seconds = ms / 1_000;
    let days = i64::try_from(seconds / 86_400).unwrap_or_default() + 719_468;
    let era = days.div_euclid(146_097);
    let day_of_era = days.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted + 2) / 5 + 1;
    let month = if shifted < 10 {
        shifted + 3
    } else {
        shifted - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        seconds / 3_600 % 24,
        seconds / 60 % 60,
        seconds % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expiry_timestamps_are_utc_with_seconds() {
        assert_eq!(timestamp(0), "1970-01-01T00:00:00Z");
        assert_eq!(timestamp(1_709_210_096_000), "2024-02-29T12:34:56Z");
        assert_eq!(timestamp(1_798_761_599_000), "2026-12-31T23:59:59Z");
    }

    #[test]
    fn results_need_a_complete_status() {
        let parsed = |value: Value| parse_result(value.to_string().as_bytes()).is_some();
        let ready = json!({"status":"ready","summary":"Done","question":"","reason":""});
        assert!(parsed(ready.clone()));
        let mut changed = ready.clone();
        changed["artifacts"] = json!([{"name":"log.txt","sha256":"0"}]);
        assert!(parsed(changed));
        for (field, value) in [
            ("status", json!("done")),
            ("summary", json!(" ")),
            ("question", json!("Which?")),
            ("reason", json!(3)),
            ("extra", json!("")),
        ] {
            let mut changed = ready.clone();
            changed[field] = value;
            assert!(!parsed(changed), "{field}");
        }
        assert!(parsed(
            json!({"status":"waiting","summary":"Ask","question":"Which?","reason":"Unclear"})
        ));
    }

    #[test]
    fn artifact_names_cannot_leave_their_directory() {
        for name in ["log.txt", "a-b_c.png"] {
            assert!(artifact_name(name));
        }
        for name in ["", ".", "..", "../x", "a/b", ".env", "a b", "a\n"] {
            assert!(!artifact_name(name), "{name}");
        }
    }
}
