use super::agent_permissions::Access;
use super::model_gateway::Gateway;
use super::project_profiles::ProjectProfiles;
use super::{
    AgentAttempt, Cancellation, ModelMeter, Outcome, configured_model_gateway, project_sandbox,
    runner, string,
};
use crate::storage::OperatorCheckpoint;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::borrow::Cow;
use std::env;
use std::fs;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Backend {
    Codex,
    Pi,
}

impl Backend {
    pub(super) fn configured() -> Outcome<Self> {
        match env::var("PIKA_PROJECT_IMPLEMENTATION_BACKEND") {
            Err(env::VarError::NotPresent) => Ok(Self::Codex),
            Ok(value) if value == "codex" => Ok(Self::Codex),
            Ok(value) if value == "pi" => Ok(Self::Pi),
            _ => Err("PIKA_PROJECT_IMPLEMENTATION_BACKEND must be codex or pi.".into()),
        }
    }

    pub(super) fn saved(run: &Value) -> Outcome<Self> {
        run.get("implementationBackend")
            .map(|value| serde_json::from_value(value.clone()).map_err(Into::into))
            .unwrap_or(Ok(Self::Codex))
    }

    pub(super) fn attribution(self) -> &'static str {
        match self {
            Self::Codex => "Codex",
            Self::Pi => "Pi",
        }
    }
}

pub(super) enum ProjectRunner {
    Codex,
    Pi(PiProject),
}

impl ProjectRunner {
    pub(super) fn load(backend: Backend, revision: &str, model: Option<&str>) -> Outcome<Self> {
        match backend {
            Backend::Codex => Ok(Self::Codex),
            Backend::Pi => {
                let config = configured_model_gateway()?;
                if model.is_some_and(|model| model != config.model()) {
                    return Err(
                        "The saved Pi model differs from the configured provider model.".into(),
                    );
                }
                let runtime = executable("PIKA_PROJECT_PI_RUNTIME")?;
                let broker = executable("PIKA_PROJECT_PI_BROKER")?;
                let linux_runner = if cfg!(target_os = "linux") {
                    Some(executable("PIKA_BWRAP")?)
                } else {
                    None
                };
                let closure = env::var_os("PIKA_PROJECT_PI_RUNTIME_CLOSURE")
                    .ok_or("Configure PIKA_PROJECT_PI_RUNTIME_CLOSURE with the trusted runtime closure file.")?;
                let paths = fs::read_to_string(closure)?;
                let paths: Vec<PathBuf> = paths
                    .lines()
                    .filter(|line| !line.is_empty())
                    .map(PathBuf::from)
                    .collect();
                if paths.is_empty() || paths.len() > 500 {
                    return Err("Invalid project Pi runtime closure.".into());
                }
                Ok(Self::Pi(PiProject {
                    config,
                    runtime,
                    broker,
                    linux_runner,
                    paths,
                    revision: revision.to_owned(),
                    profiles: None,
                }))
            }
        }
    }

    pub(super) fn baseline(&self, central: bool) -> Outcome<Option<String>> {
        match self {
            Self::Codex => {
                runner()?;
                if central {
                    configured_model_gateway()?;
                } else {
                    super::configured_model()?;
                }
                Ok(None)
            }
            Self::Pi(pi) => Ok(Some(pi.config.model().to_owned())),
        }
    }
}

pub(super) struct PiProject {
    config: super::model_gateway::GatewayConfig,
    runtime: PathBuf,
    broker: PathBuf,
    linux_runner: Option<PathBuf>,
    paths: Vec<PathBuf>,
    revision: String,
    profiles: Option<ProjectProfiles>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectReceipt {
    result: Value,
    project_checkpoint: Option<OperatorCheckpoint>,
}

impl PiProject {
    pub(super) fn configure(
        &mut self,
        root: &Path,
        cancellation: &Cancellation,
    ) -> Outcome<String> {
        let timeout =
            super::agent_timeout(env::var_os("PIKA_IMPLEMENTATION_AGENT_TIMEOUT_MS").as_deref())?;
        let profiles = ProjectProfiles::load(root, &self.revision, cancellation, timeout)?;
        let mut policy = Vec::new();
        for name in ["operator", "implementation", "reviewer"] {
            let role = profiles.role(name)?;
            if role.resources.is_some()
                && (!cfg!(target_os = "linux")
                    || ["PIKA_CGROUP_ROOT", "PIKA_CGROUP_JOIN"]
                        .iter()
                        .any(|name| env::var_os(name).is_none_or(|value| value.is_empty())))
            {
                return Err("Project Pi resource limits require a delegated Linux cgroup.".into());
            }
            policy.push(json!({"role":name,"agent":role.agent,"write":role.write,
                "timeoutMs":role.timeout.as_millis(),"resources":role.resources}));
        }
        let fingerprint = super::digest(
            &json!({"version":1,"platform":env::consts::OS,"roles":policy}).to_string(),
        );
        self.profiles = Some(profiles);
        Ok(fingerprint)
    }

    pub(super) fn run(
        &self,
        workspace: &Path,
        access: Access,
        output: &Path,
        schema: Option<&Path>,
        prompt: &str,
        meter: Option<&ModelMeter>,
        attempt: &mut AgentAttempt<'_>,
        cancellation: &Cancellation,
    ) -> Outcome<(String, Vec<Value>)> {
        let role = match attempt.role {
            "operator" => "operator",
            "implementation" => "implementation",
            _ => "reviewer",
        };
        if matches!(access, Access::Write) != (role == "implementation") {
            return Err("Project Pi attempt access does not match its role.".into());
        }
        let profile = self
            .profiles
            .as_ref()
            .ok_or("Missing project Pi profiles")?
            .role(role)?;
        let timeout = profile.timeout;
        let shell = cfg!(target_os = "linux")
            && role != "operator"
            && profile.agent.as_ref().is_none_or(|agent| {
                agent["tools"]
                    .as_array()
                    .is_some_and(|tools| tools.iter().any(|tool| tool == "bash"))
            });
        let workspace = workspace.canonicalize()?;
        let scratch = output.with_extension("pi-scratch");
        fs::DirBuilder::new().mode(0o700).create(&scratch)?;
        let scratch = scratch.canonicalize()?;
        let prompt = if !shell && role == "reviewer" {
            let patch = super::git(
                &workspace,
                &[
                    "diff",
                    "--cached",
                    "--binary",
                    "--no-ext-diff",
                    "--no-textconv",
                ],
                b"",
            )?;
            fs::write(scratch.join("review.patch"), patch)?;
            let artifact = if cfg!(target_os = "linux") {
                "/scratch/review.patch".to_owned()
            } else {
                let directory = scratch
                    .file_name()
                    .and_then(|name| name.to_str())
                    .ok_or("Invalid Pi scratch path")?;
                format!("../{directory}/review.patch")
            };
            Cow::Owned(format!(
                "{prompt}\n\nRead the staged candidate with the read tool at {artifact}. This role has no shell."
            ))
        } else if !shell && role == "implementation" {
            Cow::Owned(format!(
                "{prompt}\n\nUse the available tools. This role has no shell. Report which proposed verification commands could not run."
            ))
        } else {
            Cow::Borrowed(prompt)
        };
        let argv = project_sandbox::argv(
            &workspace,
            &scratch,
            &self.runtime,
            &self.paths,
            self.linux_runner.as_deref(),
            profile.write,
            profile.resources.is_some(),
        )?;
        let schema: Value = serde_json::from_slice(&fs::read(
            schema.ok_or("Missing project Pi result schema")?,
        )?)?;
        let gateway = match meter {
            Some(meter) if meter.config.model() == self.config.model() => {
                meter.start(&attempt.session_id)?
            }
            Some(_) => {
                return Err("The saved Pi model differs from the metered provider model.".into());
            }
            None => Gateway::start_local(&self.config)?,
        };
        let mut request = json!({"gateway":gateway.project_pi_access(),"request":{
            "version":1,"sessionId":attempt.session_id,"revision":self.revision,"role":role,"prompt":prompt,"schema":schema,
        }});
        if let Some(session) = &attempt.project_session {
            request["projectSession"] = json!({"sessionId":session.id,"checkpoint":session.prior});
        }
        if let Some(agent) = &profile.agent {
            request["request"]["profile"] = agent.clone();
        }
        if let Some(resources) = &profile.resources {
            request["resources"] = resources.clone();
        }
        let mut input = serde_json::to_vec(&request)?;
        input.push(b'\n');
        let mut process = Command::new(&self.broker);
        process.env_clear().args(argv);
        if profile.resources.is_some() {
            for name in ["PIKA_CGROUP_ROOT", "PIKA_CGROUP_JOIN"] {
                process.env(
                    name,
                    env::var_os(name).ok_or("Missing project Pi cgroup configuration")?,
                );
            }
        }
        let result = cancellation.command_with_limits(
            process,
            &input,
            super::AGENT_OUTPUT_LIMIT,
            timeout,
            None,
        );
        cancellation.check()?;
        if let Some(required) = gateway.hold() {
            return Err(super::BudgetHold(required.parse()?).into());
        }
        let response = result.map_err(|error| {
            let error = super::agent_command_error(error, timeout);
            if error.is::<super::AgentLimitError>() {
                error
            } else {
                "Project Pi sandbox could not finish its turn.".into()
            }
        })?;
        let receipt: ProjectReceipt =
            serde_json::from_str(&response).map_err(|_| "Invalid project Pi receipt.")?;
        let output = receipt.result;
        if output["version"] != 1
            || output["sessionId"] != attempt.session_id
            || output["revision"] != self.revision
            || output["role"] != role
            || !output["result"].is_object()
        {
            return Err("Project Pi response does not match its assignment.".into());
        }
        match (&mut attempt.project_session, receipt.project_checkpoint) {
            (Some(session), Some(checkpoint)) => {
                if checkpoint.session_id != session.id {
                    return Err("Project Pi checkpoint does not match its assignment.".into());
                }
                session.staged = Some(checkpoint);
            }
            (None, None) => {}
            _ => return Err("Invalid project Pi checkpoint receipt.".into()),
        }
        attempt.spans.observe_pi(&output["tools"]);
        let messages = output["messages"]
            .as_array()
            .ok_or("Invalid project Pi messages")?
            .iter()
            .take(100)
            .filter_map(|message| {
                let role = string(message, "role").ok()?;
                let text = string(message, "text").ok()?;
                matches!(role.as_str(), "assistant" | "tool").then(
                    || json!({"role":role,"text":text.chars().take(2000).collect::<String>()}),
                )
            })
            .collect();
        Ok((output["result"].to_string(), messages))
    }
}

fn executable(variable: &str) -> Outcome<PathBuf> {
    let path = PathBuf::from(
        env::var_os(variable)
            .ok_or_else(|| format!("Configure {variable} with an executable path."))?,
    );
    if !path.is_absolute()
        || !fs::metadata(&path)
            .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
    {
        return Err(format!("{variable} must name an absolute executable path.").into());
    }
    Ok(path)
}
