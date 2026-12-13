use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const DEFAULT_CAP_NANO_USD: u64 = 100_000_000_000;
pub const MAX_CAP_NANO_USD: u64 = 9_000_000_000_000;
const MAX_SNAPSHOT_BYTES: usize = 65_536;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Subject {
    Implementation,
    Reviewer,
    Loop,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Arm {
    pub id: String,
    pub model: String,
    pub skill: String,
    pub revision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub document_digest: Option<String>,
    pub instructions: String,
    pub network: String,
    #[serde(rename = "memoryMiB")]
    pub memory_mib: u64,
    pub timeout_ms: u64,
}

impl Arm {
    pub fn effective_snapshot<'a>(&'a self, case: &'a EvalCase) -> Option<&'a str> {
        if self.repository_digest.is_some() {
            None
        } else {
            self.snapshot.as_deref().or(case.snapshot.as_deref())
        }
    }

    fn validate(&self) -> Result<(), String> {
        self.validate_readback()?;
        if !matches!(self.network.as_str(), "none" | "allowlisted") {
            return Err(format!(
                "Arm {} must use none or allowlisted networking.",
                self.id
            ));
        }
        if (self.network == "allowlisted") != self.document_digest.is_some() {
            return Err(format!(
                "Arm {} must supply a pinned document exactly when networking is allowlisted.",
                self.id
            ));
        }
        if self.repository_digest.is_some()
            && (self.snapshot.is_some() || !valid_git_revision(&self.revision))
        {
            return Err(format!(
                "Arm {} requires a full Git commit and an exclusive repository source.",
                self.id
            ));
        }
        if !(128..=8192).contains(&self.memory_mib) {
            return Err(format!(
                "Arm {} must specify memory from 128 to 8192 MiB.",
                self.id
            ));
        }
        if !(1000..=900_000).contains(&self.timeout_ms) {
            return Err(format!(
                "Arm {} must specify a timeout from 1000 to 900000 ms.",
                self.id
            ));
        }
        Ok(())
    }

    fn validate_readback(&self) -> Result<(), String> {
        if !valid_id(&self.id) {
            return Err("The arm has an invalid ID.".into());
        }
        for (field, value) in [
            ("model", &self.model),
            ("skill", &self.skill),
            ("revision", &self.revision),
        ] {
            if !valid_version(value) {
                return Err(format!(
                    "Arm {} must identify an explicit {field} version of at most 128 bytes.",
                    self.id
                ));
            }
        }
        if !valid_text(&self.instructions, 8192) {
            return Err(format!(
                "Arm {} must provide instructions of at most 8192 bytes.",
                self.id
            ));
        }
        if self
            .snapshot
            .as_deref()
            .is_some_and(|snapshot| !valid_text(snapshot, MAX_SNAPSHOT_BYTES))
        {
            return Err(format!(
                "Arm {} must provide a text snapshot of at most {MAX_SNAPSHOT_BYTES} bytes.",
                self.id
            ));
        }
        if !valid_version(&self.network) {
            return Err(format!("Arm {} has invalid network settings.", self.id));
        }
        if [&self.repository_digest, &self.document_digest]
            .into_iter()
            .flatten()
            .any(|digest| !valid_pinned_digest(digest))
        {
            return Err(format!(
                "Arm {} has an invalid pinned SHA-256 digest.",
                self.id
            ));
        }
        if self.memory_mib > MAX_SAFE_INTEGER || self.timeout_ms > MAX_SAFE_INTEGER {
            return Err(format!(
                "Arm {} has unrepresentable resource limits.",
                self.id
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub question: String,
    pub subject: Subject,
    pub eval_set_id: String,
    pub arms: Vec<Arm>,
    pub repetitions: u64,
    pub criteria: String,
    pub cap_nano_usd: u64,
}

impl Plan {
    pub fn validate(&self, set: &EvalSet) -> Result<(), String> {
        if self.eval_set_id != set.id {
            return Err("The evaluation set does not match the plan.".into());
        }
        set.validate()?;
        if !valid_text(&self.question, 2048) || !valid_text(&self.criteria, 2048) {
            return Err(
                "The question and criteria must each contain 1 to 2048 bytes of text.".into(),
            );
        }
        if !(2..=8).contains(&self.arms.len()) {
            return Err("The plan requires 2 to 8 arms.".into());
        }
        if !(1..=10).contains(&self.repetitions) {
            return Err("The plan requires 1 to 10 repetitions.".into());
        }
        if self.trial_count(set) > 512 {
            return Err("The plan can schedule at most 512 trials.".into());
        }
        if !(1..=MAX_CAP_NANO_USD).contains(&self.cap_nano_usd) {
            return Err(format!(
                "The spending cap must be 1 to {MAX_CAP_NANO_USD} nanoUSD."
            ));
        }
        let mut ids = BTreeSet::new();
        for (index, arm) in self.arms.iter().enumerate() {
            if !valid_id(&arm.id) || !ids.insert(&arm.id) {
                return Err("Arms must have distinct IDs of at most 128 ASCII letters, digits, underscores, or hyphens.".into());
            }
            arm.validate()?;
            for earlier in &self.arms[..index] {
                if arm.revision == earlier.revision {
                    continue;
                }
                let distinct_snapshots = matches!(
                    (earlier.snapshot.as_deref(), arm.snapshot.as_deref()),
                    (Some(left), Some(right)) if left != right
                );
                let distinct_repositories = matches!(
                    (earlier.repository_digest.as_deref(), arm.repository_digest.as_deref()),
                    (Some(left), Some(right)) if left != right
                );
                if !distinct_snapshots && !distinct_repositories {
                    return Err(format!(
                        "Arms {} and {} require distinct frozen snapshots or distinct pinned repositories because their revisions differ.",
                        earlier.id, arm.id
                    ));
                }
            }
        }
        Ok(())
    }

    pub fn trials(&self, experiment: &str, set: &EvalSet) -> Vec<Trial> {
        if !valid_id(experiment) || self.validate(set).is_err() {
            return Vec::new();
        }
        let mut trials = Vec::with_capacity(self.trial_count(set));
        for case in &set.cases {
            for repetition in 1..=self.repetitions {
                let first = trials.len();
                for arm in &self.arms {
                    let hash = Sha256::new()
                        .chain_update(b"research-trial-v1\0")
                        .chain_update(experiment.as_bytes())
                        .chain_update([0])
                        .chain_update(case.id.as_bytes())
                        .chain_update([0])
                        .chain_update(arm.id.as_bytes())
                        .chain_update([0])
                        .chain_update(repetition.to_be_bytes())
                        .finalize();
                    trials.push(Trial {
                        id: format!("{hash:x}"),
                        case_id: case.id.clone(),
                        arm_id: arm.id.clone(),
                        repetition,
                        status: "queued".into(),
                        observation: None,
                        passed: None,
                        reason: None,
                    });
                }
                trials[first..].sort_unstable_by(|left, right| left.id.cmp(&right.id));
            }
        }
        trials
    }

    fn trial_count(&self, set: &EvalSet) -> usize {
        self.arms.len() * set.cases.len() * self.repetitions as usize
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalCase {
    pub id: String,
    pub input: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_run: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalSet {
    pub id: String,
    pub name: String,
    pub digest: String,
    pub cases: Vec<EvalCase>,
}

impl EvalSet {
    pub fn validate(&self) -> Result<(), String> {
        if !valid_id(&self.id) {
            return Err("The evaluation set must have a valid ID.".into());
        }
        if !valid_text(&self.name, 160) {
            return Err("The evaluation set name must contain 1 to 160 bytes of text.".into());
        }
        if !valid_digest(&self.digest) {
            return Err("The evaluation set must have a SHA-256 digest.".into());
        }
        if !(1..=64).contains(&self.cases.len()) {
            return Err("The evaluation set requires 1 to 64 cases.".into());
        }
        let mut ids = BTreeSet::new();
        for case in &self.cases {
            if !valid_id(&case.id) || !ids.insert(&case.id) {
                return Err("Cases must have distinct IDs of at most 128 ASCII letters, digits, underscores, or hyphens.".into());
            }
            if !valid_text(&case.input, 8192) {
                return Err(format!(
                    "Case {} must provide input of at most 8192 bytes.",
                    case.id
                ));
            }
            if case.source_run.as_deref().is_some_and(|id| !valid_id(id)) {
                return Err(format!("Case {} has an invalid source run ID.", case.id));
            }
            if case.snapshot.as_deref().is_some_and(|snapshot| {
                snapshot.len() > MAX_SNAPSHOT_BYTES || snapshot.contains('\0')
            }) {
                return Err(format!(
                    "Case {} must provide a text snapshot of at most {MAX_SNAPSHOT_BYTES} bytes.",
                    case.id
                ));
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub id: String,
    pub role: String,
    pub text: String,
    pub at_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResearchSession {
    pub id: String,
    pub title: String,
    pub subject: Subject,
    pub turns: Vec<Turn>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<Plan>,
    pub revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservationEvent {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservationSandbox {
    pub network: String,
    pub workspace: String,
    pub cpu_percent: u64,
    pub memory_bytes: u64,
    pub max_processes: u64,
    pub timeout_ms: u64,
    pub runtime_digest: String,
    pub model_provider: String,
    pub model_version: String,
    pub input_digest: String,
    pub instructions_digest: String,
}

impl ObservationSandbox {
    fn validate_readback(&self) -> Result<(), String> {
        if ![
            &self.network,
            &self.workspace,
            &self.model_provider,
            &self.model_version,
        ]
        .into_iter()
        .all(|value| valid_version(value))
            || ![
                &self.runtime_digest,
                &self.input_digest,
                &self.instructions_digest,
            ]
            .into_iter()
            .all(|value| valid_digest(value))
            || [
                self.cpu_percent,
                self.memory_bytes,
                self.max_processes,
                self.timeout_ms,
            ]
            .into_iter()
            .any(|value| value > MAX_SAFE_INTEGER)
        {
            return Err("The sandbox readback contains invalid metadata.".into());
        }
        Ok(())
    }

    fn validate(&self, arm: &Arm) -> Result<(), String> {
        if self.workspace != "ephemeral" || self.network != arm.network {
            return Err(
                "The observed sandbox workspace or network differs from the assignment.".into(),
            );
        }
        if self.cpu_percent != 100
            || self.max_processes != 128
            || Some(self.memory_bytes) != arm.memory_mib.checked_mul(1024 * 1024)
            || self.timeout_ms != arm.timeout_ms
        {
            return Err("The observed sandbox resource limits differ from the assignment.".into());
        }
        if self.instructions_digest != format!("{:x}", Sha256::digest(arm.instructions.as_bytes()))
        {
            return Err("The observed instructions digest differs from the assignment.".into());
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryCheck {
    pub exit_code: u64,
    pub output: String,
}

impl RepositoryCheck {
    fn valid(&self) -> bool {
        self.exit_code <= 255
            && self.output.len() <= 4096
            && !self
                .output
                .chars()
                .any(|ch| ch.is_control() && !matches!(ch, '\r' | '\n' | '\t'))
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryReceipt {
    pub digest: String,
    pub revision: String,
    pub build: RepositoryCheck,
    pub test: RepositoryCheck,
}

impl RepositoryReceipt {
    pub fn checks_passed(&self) -> bool {
        self.build.exit_code == 0 && self.test.exit_code == 0
    }

    fn valid(&self) -> bool {
        valid_pinned_digest(&self.digest)
            && valid_git_revision(&self.revision)
            && self.build.valid()
            && self.test.valid()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    pub actual: Arm,
    pub output: String,
    pub duration_ms: u64,
    pub cost_nano_usd: u64,
    pub events: Vec<ObservationEvent>,
    pub complete: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<ObservationSandbox>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository: Option<RepositoryReceipt>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub document_digest: Option<String>,
}

impl Observation {
    pub fn validate(&self, arm: &Arm) -> Result<(), String> {
        self.validate_readback()?;
        if !self.complete {
            return Err("The trial evidence is incomplete.".into());
        }
        if &self.actual != arm {
            return Err("The observed arm does not match the registered arm.".into());
        }
        if self.duration_ms > arm.timeout_ms {
            return Err("The observed duration exceeded the registered timeout.".into());
        }
        if let Some(sandbox) = &self.sandbox {
            sandbox.validate(arm)?;
        }
        match (arm.repository_digest.as_deref(), &self.repository) {
            (None, None) => {}
            (Some(digest), Some(receipt))
                if digest == receipt.digest && arm.revision == receipt.revision => {}
            _ => return Err("The repository evidence differs from the assigned source.".into()),
        }
        if self.document_digest != arm.document_digest {
            return Err("The document evidence differs from the assigned input.".into());
        }
        Ok(())
    }

    pub fn validate_readback(&self) -> Result<(), String> {
        self.actual.validate_readback()?;
        if self.duration_ms > MAX_SAFE_INTEGER {
            return Err("The observed duration is out of range.".into());
        }
        if self.cost_nano_usd > MAX_CAP_NANO_USD {
            return Err("The observed cost is out of range.".into());
        }
        if self.output.len() > 16 * 1024 || self.output.contains('\0') {
            return Err("The trial output exceeds the supported text limits.".into());
        }
        if self.events.len() > 32 {
            return Err("The trial can record at most 32 events.".into());
        }
        let mut event_bytes = 0;
        for event in &self.events {
            if event.name.trim().is_empty() {
                return Err("Each trial event requires a name.".into());
            }
            if event.kind.as_deref().is_some_and(|kind| {
                !matches!(
                    kind,
                    "tool" | "decision" | "context" | "compaction" | "recovery"
                )
            }) {
                return Err("The trial event kind is unsupported.".into());
            }
            if [event.started_at_ms, event.finished_at_ms]
                .into_iter()
                .flatten()
                .any(|time| time > MAX_SAFE_INTEGER)
                || event
                    .started_at_ms
                    .zip(event.finished_at_ms)
                    .is_some_and(|(start, finish)| finish < start)
            {
                return Err("The trial event timestamps are invalid.".into());
            }
            for value in [
                Some(event.name.as_str()),
                event.kind.as_deref(),
                event.input.as_deref(),
                event.output.as_deref(),
                event.parent.as_deref(),
            ]
            .into_iter()
            .flatten()
            {
                event_bytes += value.len();
                if event_bytes > 24 * 1024 || value.contains('\0') {
                    return Err("The trial events exceed the supported text limits.".into());
                }
            }
        }
        if let Some(sandbox) = &self.sandbox {
            sandbox.validate_readback()?;
        }
        if self
            .repository
            .as_ref()
            .is_some_and(|receipt| !receipt.valid())
        {
            return Err(
                "The repository evidence has invalid build, test, or source metadata.".into(),
            );
        }
        if self
            .document_digest
            .as_deref()
            .is_some_and(|digest| !valid_pinned_digest(digest))
        {
            return Err("The document evidence has an invalid SHA-256 digest.".into());
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trial {
    pub id: String,
    pub case_id: String,
    pub arm_id: String,
    pub repetition: u64,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observation: Option<Observation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub passed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    pub summary: String,
    pub decision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidate_arm_id: Option<String>,
    pub evidence_digest: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResearchExperiment {
    pub id: String,
    pub session_id: String,
    pub revision: u64,
    pub plan_digest: String,
    pub plan: Plan,
    pub status: String,
    pub trials: Vec<Trial>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finding: Option<Finding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub applied_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_version: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanRevision {
    pub session_id: String,
    pub revision: u64,
    pub digest: String,
    pub plan: Plan,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResearchState {
    #[serde(default)]
    pub revisions: Vec<PlanRevision>,
    pub sessions: Vec<ResearchSession>,
    pub experiments: Vec<ResearchExperiment>,
    pub eval_sets: Vec<EvalSet>,
    pub auto_register: bool,
    pub cap_nano_usd: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_loop_version: Option<String>,
}

impl Default for ResearchState {
    fn default() -> Self {
        Self {
            sessions: vec![],
            revisions: vec![],
            experiments: vec![],
            eval_sets: vec![],
            auto_register: false,
            cap_nano_usd: DEFAULT_CAP_NANO_USD,
            active_loop_version: None,
        }
    }
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn valid_text(value: &str, limit: usize) -> bool {
    value.len() <= limit && !value.trim().is_empty() && !value.contains('\0')
}

fn valid_version(value: &str) -> bool {
    valid_text(value, 128)
        && !value
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
}

fn valid_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn valid_pinned_digest(value: &str) -> bool {
    value.len() == 64 && lowercase_hex(value)
}

fn valid_git_revision(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && lowercase_hex(value)
}

fn lowercase_hex(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

#[cfg(test)]
mod tests;
