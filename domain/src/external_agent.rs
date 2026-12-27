use serde::{Deserialize, Serialize};

pub const MAX_ATTEMPTS: usize = 2;
pub const CLEANUP_NOTICE_MS: u64 = 15 * 60 * 1_000;
pub const CREATE_REPLAY_MS: u64 = 24 * 60 * 60 * 1_000;
pub const ABSENCE_CONFIRMED_MS: u64 = 2 * 60 * 1_000;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(
    tag = "support",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Support {
    Native,
    Limited { reason: String },
    Unsupported { reason: String },
}

impl Support {
    pub fn available(&self) -> bool {
        !matches!(self, Self::Unsupported { .. })
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Capabilities {
    pub start: Support,
    pub list: Support,
    pub status: Support,
    pub events: Support,
    pub follow_up: Support,
    pub stop: Support,
    pub collect: Support,
    pub release: Support,
}

impl Capabilities {
    pub fn runs_unattended(&self) -> bool {
        [
            &self.start,
            &self.status,
            &self.stop,
            &self.collect,
            &self.release,
        ]
        .into_iter()
        .all(Support::available)
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Backend {
    #[default]
    Boat,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Step {
    Reserving,
    CreatingKey,
    CreatingSandbox,
    Uploading,
    ReadyToPrompt,
    SendingPrompt,
    Running,
    Collecting,
    Cleaning,
    Released,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Key {
    None,
    Unconfirmed,
    Active,
    Disabled,
    Deleted,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Sandbox {
    None,
    Requested,
    Unconfirmed,
    Present,
    Deleted,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Prompt {
    NotSent,
    Unconfirmed,
    Active,
    Ended,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Candidate,
    Question,
    OverBudget,
    Refused,
    Lost,
    AgentFailed,
    DeadlinePassed,
    InvalidResult,
    Cancelled,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Session {
    pub step: Step,
    pub key: Key,
    pub sandbox: Sandbox,
    pub prompt: Prompt,
    pub reserved: bool,
    pub settled: bool,
    pub outcome: Option<Outcome>,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Action {
    Reserve,
    LocateKey,
    CreateKey,
    CreateSandbox,
    Upload,
    SendPrompt,
    PollPrompt,
    Collect,
    DisableKey,
    StopPrompt,
    LocateSandbox,
    DeleteSandbox,
    Settle,
    DeleteKey,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Reply {
    Done,
    Unknown,
    NotSent,
    Refused,
    OverBudget,
    Absent,
    Expired,
    PromptEnded,
    PromptFailed,
    Question,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct UnexpectedReply {
    pub action: Option<Action>,
    pub reply: Reply,
}

impl Default for Session {
    fn default() -> Self {
        Self {
            step: Step::Reserving,
            key: Key::None,
            sandbox: Sandbox::None,
            prompt: Prompt::NotSent,
            reserved: false,
            settled: false,
            outcome: None,
        }
    }
}

impl Session {
    pub fn next(&self) -> Option<Action> {
        Some(match self.step {
            Step::Reserving => Action::Reserve,
            Step::CreatingKey => match self.key {
                Key::None | Key::Deleted => Action::CreateKey,
                Key::Unconfirmed => Action::LocateKey,
                Key::Active | Key::Disabled => Action::DeleteKey,
            },
            Step::CreatingSandbox => Action::CreateSandbox,
            Step::Uploading => Action::Upload,
            Step::ReadyToPrompt => Action::SendPrompt,
            Step::SendingPrompt | Step::Running => Action::PollPrompt,
            Step::Collecting => Action::Collect,
            Step::Cleaning => return self.next_cleanup(),
            Step::Released => return None,
        })
    }

    fn next_cleanup(&self) -> Option<Action> {
        if self.key == Key::Active {
            return Some(Action::DisableKey);
        }
        if self.sandbox == Sandbox::Present
            && matches!(self.prompt, Prompt::Unconfirmed | Prompt::Active)
        {
            return Some(Action::StopPrompt);
        }
        match (self.sandbox, self.key) {
            (Sandbox::Present, _) => Some(Action::DeleteSandbox),
            (Sandbox::Requested | Sandbox::Unconfirmed, _) => Some(Action::LocateSandbox),
            (_, Key::Unconfirmed) => Some(Action::LocateKey),
            _ if self.reserved && !self.settled => Some(Action::Settle),
            (_, Key::Disabled) => Some(Action::DeleteKey),
            _ => None,
        }
    }

    pub fn begin(mut self) -> Self {
        match self.next() {
            Some(Action::Reserve) => self.reserved = true,
            Some(Action::CreateKey) => self.key = Key::Unconfirmed,
            Some(Action::CreateSandbox) if self.sandbox == Sandbox::None => {
                self.sandbox = Sandbox::Requested;
            }
            Some(Action::SendPrompt) => {
                self.step = Step::SendingPrompt;
                self.prompt = Prompt::Unconfirmed;
            }
            _ => {}
        }
        self
    }

    pub fn finish(mut self, action: Action, reply: Reply) -> Result<Self, UnexpectedReply> {
        match (action, reply) {
            (Action::Reserve, Reply::Done) => self.step = Step::CreatingKey,
            (Action::Reserve, Reply::OverBudget) => {
                self.reserved = false;
                self.conclude(Outcome::OverBudget);
            }
            (Action::Reserve, Reply::Refused) => {
                self.reserved = false;
                self.conclude(Outcome::Refused);
            }
            (Action::CreateKey, Reply::Done) => {
                self.key = Key::Active;
                self.step = Step::CreatingSandbox;
            }
            (Action::CreateKey, Reply::Refused) => {
                self.key = Key::None;
                self.conclude(Outcome::Refused);
            }
            (Action::LocateKey, Reply::Done) => self.key = Key::Active,
            (Action::LocateKey, Reply::Absent) => self.key = Key::Deleted,
            (Action::DisableKey, Reply::Done) => self.key = Key::Disabled,
            (Action::DeleteKey, Reply::Done | Reply::Absent) => self.key = Key::Deleted,
            (Action::DisableKey, Reply::Absent) => self.key = Key::Deleted,
            (Action::CreateSandbox, Reply::Done) => {
                self.sandbox = Sandbox::Present;
                self.step = Step::Uploading;
            }
            (Action::CreateSandbox, Reply::Refused) => {
                if self.sandbox == Sandbox::Requested {
                    self.sandbox = Sandbox::None;
                }
                self.conclude(Outcome::Refused);
            }
            (Action::CreateSandbox, Reply::Expired) => self.conclude(Outcome::Lost),
            (Action::LocateSandbox, Reply::Done) => self.sandbox = Sandbox::Present,
            (Action::LocateSandbox, Reply::Absent) => self.sandbox = Sandbox::Deleted,
            (Action::DeleteSandbox, Reply::Done | Reply::Absent) => {
                self.sandbox = Sandbox::Deleted;
            }
            (Action::Upload, Reply::Done) => self.step = Step::ReadyToPrompt,
            (Action::Upload, Reply::Refused) => self.conclude(Outcome::Refused),
            (Action::SendPrompt, Reply::Done) => {
                self.prompt = Prompt::Active;
                self.step = Step::Running;
            }
            (Action::SendPrompt, Reply::Refused) => {
                self.prompt = Prompt::NotSent;
                self.conclude(Outcome::Refused);
            }
            (Action::SendPrompt, Reply::Unknown) => self.conclude(Outcome::Lost),
            (Action::PollPrompt, Reply::PromptEnded) => {
                self.prompt = Prompt::Ended;
                self.step = Step::Collecting;
            }
            (Action::PollPrompt, Reply::PromptFailed) => {
                self.prompt = Prompt::Ended;
                self.conclude(Outcome::AgentFailed);
            }
            (Action::PollPrompt | Action::Collect | Action::Upload, Reply::Absent) => {
                self.sandbox = Sandbox::Deleted;
                self.conclude(Outcome::Lost);
            }
            (Action::Collect, Reply::Done) => self.conclude(Outcome::Candidate),
            (Action::Collect, Reply::Question) => self.conclude(Outcome::Question),
            (Action::Collect, Reply::Refused) => self.conclude(Outcome::InvalidResult),
            (Action::StopPrompt, Reply::Done | Reply::Absent) => self.prompt = Prompt::Ended,
            (Action::Settle, Reply::Done | Reply::Refused) => self.settled = true,
            (Action::CreateKey, Reply::NotSent) => self.key = Key::None,
            (Action::CreateSandbox, Reply::NotSent) => {
                if self.sandbox == Sandbox::Requested {
                    self.sandbox = Sandbox::None;
                }
            }
            (Action::SendPrompt, Reply::NotSent) => {
                self.prompt = Prompt::NotSent;
                self.step = Step::ReadyToPrompt;
            }
            (Action::CreateSandbox, Reply::Unknown) => self.sandbox = Sandbox::Unconfirmed,
            (_, Reply::Unknown | Reply::NotSent) => {}
            _ => {
                return Err(UnexpectedReply {
                    action: Some(action),
                    reply,
                });
            }
        }
        Ok(self.release_when_clean())
    }

    pub fn cancel(mut self) -> Self {
        self.conclude(Outcome::Cancelled);
        self.release_when_clean()
    }

    pub fn deadline_passed(mut self) -> Self {
        self.conclude(Outcome::DeadlinePassed);
        self.release_when_clean()
    }

    pub fn recover(mut self) -> Self {
        if self.sandbox == Sandbox::Requested {
            self.sandbox = Sandbox::Unconfirmed;
        }
        if self.step == Step::SendingPrompt {
            self.conclude(Outcome::Lost);
        }
        self
    }

    fn conclude(&mut self, outcome: Outcome) {
        if self.outcome.is_none() {
            self.outcome = Some(outcome);
            self.step = Step::Cleaning;
        }
    }

    fn release_when_clean(mut self) -> Self {
        if self.step == Step::Cleaning && self.next_cleanup().is_none() {
            self.step = Step::Released;
        }
        self
    }

    pub fn holds_resources(&self) -> bool {
        self.step != Step::Released
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Start {
    First,
    Recovery,
    Repair,
}

pub fn next_attempt(since_answer: &[Session], changes_requested: bool) -> Option<Start> {
    let since_answer = since_answer
        .iter()
        .filter(|session| session.outcome != Some(Outcome::OverBudget))
        .collect::<Vec<_>>();
    let Some(last) = since_answer.last() else {
        return Some(Start::First);
    };
    if since_answer.len() >= MAX_ATTEMPTS || last.holds_resources() {
        return None;
    }
    match last.outcome {
        Some(Outcome::Lost) => Some(Start::Recovery),
        Some(Outcome::Candidate) if changes_requested => Some(Start::Repair),
        _ => None,
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FollowUp {
    Pending,
    Sending,
    Steered,
    Late,
    NotDelivered,
    Unconfirmed,
}

impl FollowUp {
    pub fn recover(self) -> Self {
        match self {
            Self::Sending => Self::Unconfirmed,
            other => other,
        }
    }
}

pub fn cleanup_retry_ms(failures: u32) -> u64 {
    (5_000_u64 << failures.min(7)).min(10 * 60 * 1_000)
}

pub fn cleanup_incomplete(session: &Session, cleaning_since_ms: u64, now_ms: u64) -> bool {
    session.step == Step::Cleaning && now_ms.saturating_sub(cleaning_since_ms) >= CLEANUP_NOTICE_MS
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct NanoUsd(pub i64);

impl Serialize for NanoUsd {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for NanoUsd {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        text.parse()
            .ok()
            .filter(|amount: &i64| *amount >= 0 && amount.to_string() == text)
            .map(Self)
            .ok_or_else(|| serde::de::Error::custom("expected a nano-USD amount"))
    }
}

pub const MAX_SESSION_LIMIT: NanoUsd = NanoUsd(1_000_000_000_000);

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub backend: Backend,
    pub agent: String,
    pub model: String,
    pub network_hosts: Vec<String>,
    pub run_ms: u64,
    pub model_limit_nano_usd: NanoUsd,
    pub sandbox_limit_nano_usd: NanoUsd,
}

impl Plan {
    pub fn reservation(&self) -> NanoUsd {
        NanoUsd(
            self.model_limit_nano_usd
                .0
                .saturating_add(self.sandbox_limit_nano_usd.0),
        )
    }

    pub fn valid(&self) -> bool {
        plain(&self.agent, 64)
            && plain(&self.model, 256)
            && (1..=MAX_NETWORK_HOSTS).contains(&self.network_hosts.len())
            && self.network_hosts.iter().all(|host| plain(host, 253))
            && (1_000..=24 * 60 * 60 * 1_000).contains(&self.run_ms)
            && self.model_limit_nano_usd.0 > 0
            && self.sandbox_limit_nano_usd.0 > 0
            && self.reservation() <= MAX_SESSION_LIMIT
    }
}

pub const MAX_NETWORK_HOSTS: usize = 33;
pub const MAX_FOLLOW_UPS: usize = 100;
pub const MAX_FOLLOW_UP_BYTES: usize = 4_096;
pub const MAX_REPORTED_ARTIFACTS: usize = 64;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowUpReport {
    pub request_id: String,
    pub state: FollowUp,
    pub created_at_ms: u64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactReport {
    pub name: String,
    pub index: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rejected: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionReport {
    pub attempt: usize,
    pub start: Start,
    #[serde(flatten)]
    pub plan: Plan,
    pub capabilities: Capabilities,
    pub base_revision: String,
    pub step: Step,
    pub outcome: Option<Outcome>,
    pub settled: bool,
    pub sandbox_id: Option<String>,
    pub created_at_ms: u64,
    pub started_at_ms: Option<u64>,
    pub deadline_at_ms: Option<u64>,
    pub released_at_ms: Option<u64>,
    pub model_cost_nano_usd: Option<NanoUsd>,
    pub sandbox_cost_nano_usd: Option<NanoUsd>,
    pub follow_ups: Vec<FollowUpReport>,
    pub artifacts: Vec<ArtifactReport>,
    pub cleanup_since_ms: Option<u64>,
    pub last_error: Option<String>,
    pub retry_at_ms: Option<u64>,
}

impl SessionReport {
    pub fn valid(&self) -> bool {
        self.plan.valid()
            && (1..=1_000).contains(&self.attempt)
            && plain(&self.base_revision, 64)
            && optional(&self.sandbox_id, 128)
            && optional(&self.last_error, 64)
            && self.follow_ups.len() <= MAX_FOLLOW_UPS
            && self
                .follow_ups
                .iter()
                .all(|follow_up| plain(&follow_up.request_id, 128))
            && self.artifacts.len() <= MAX_REPORTED_ARTIFACTS
            && self.artifacts.iter().all(|artifact| {
                (artifact.name.is_empty() || plain(&artifact.name, 128))
                    && optional(&artifact.sha256, 64)
                    && artifact
                        .rejected
                        .as_ref()
                        .is_none_or(|reason| reason.len() <= 256 && !reason.contains('\0'))
            })
            && self
                .cost()
                .is_none_or(|cost| cost.0 <= MAX_SESSION_LIMIT.0 * 100)
    }

    pub fn cost(&self) -> Option<NanoUsd> {
        if !self.settled {
            return None;
        }
        self.model_cost_nano_usd?
            .0
            .checked_add(self.sandbox_cost_nano_usd?.0)
            .map(NanoUsd)
    }

    pub fn released(&self) -> bool {
        self.step == Step::Released
    }
}

fn optional(value: &Option<String>, limit: usize) -> bool {
    value.as_ref().is_none_or(|value| plain(value, limit))
}

fn plain(value: &str, limit: usize) -> bool {
    (1..=limit).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_graphic())
}
