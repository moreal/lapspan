use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use super::PROFILES;
use crate::{StartupError, check_identifier};

pub(super) const REVIEW_WORKFLOW: &str = "review";

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum PlanProtocol {
    #[default]
    Legacy,
    Named,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct Schedule {
    pub workers: [String; 2],
    pub concurrency: usize,
    #[serde(default)]
    pub plan_protocol: PlanProtocol,
}

impl Default for Schedule {
    fn default() -> Self {
        Self {
            workers: PROFILES.map(str::to_owned),
            concurrency: PROFILES.len(),
            plan_protocol: PlanProtocol::Legacy,
        }
    }
}

impl Schedule {
    pub fn stages(&self) -> [&str; 4] {
        ["plan", &self.workers[0], &self.workers[1], "synthesis"]
    }
}

#[derive(Clone)]
pub(super) struct ReviewSwarm {
    pub schedule: Schedule,
    projects: Option<HashSet<String>>,
}

impl Default for ReviewSwarm {
    fn default() -> Self {
        Self {
            schedule: Schedule {
                plan_protocol: PlanProtocol::Named,
                ..Schedule::default()
            },
            projects: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    workflows: Workflows,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Workflows {
    review: Workflow,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Workflow {
    #[serde(rename = "coordinator")]
    _coordinator: Coordinator,
    workers: [Worker; 2],
    concurrency: usize,
    #[serde(rename = "aggregation")]
    _aggregation: Aggregation,
    projects: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Coordinator {
    Orchestrator,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Aggregation {
    ReviewFindings,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Worker {
    slot: String,
    agent: String,
}

impl ReviewSwarm {
    pub fn parse(toml: &str) -> Result<Self, StartupError> {
        let workflow = toml::from_str::<Config>(toml)?.workflows.review;
        if workflow.workers[0].slot == workflow.workers[1].slot
            || workflow.workers.iter().any(|worker| {
                worker.agent != worker.slot || !PROFILES.contains(&worker.agent.as_str())
            })
        {
            return Err(
                "review swarm requires distinct correctness and tests slots matching their agents"
                    .into(),
            );
        }
        if !(1..=workflow.workers.len()).contains(&workflow.concurrency) {
            return Err("review swarm concurrency must be between 1 and 2".into());
        }
        let mut projects = None;
        if let Some(allowed) = workflow.projects {
            let mut unique = HashSet::new();
            for project in allowed {
                if check_identifier(&project).is_err() || !unique.insert(project) {
                    return Err("review swarm projects must be distinct valid project IDs".into());
                }
            }
            projects = Some(unique);
        }
        Ok(Self {
            schedule: Schedule {
                workers: workflow.workers.map(|worker| worker.slot),
                concurrency: workflow.concurrency,
                plan_protocol: PlanProtocol::Named,
            },
            projects,
        })
    }

    pub fn allows(&self, project: &str) -> bool {
        self.projects
            .as_ref()
            .is_none_or(|projects| projects.contains(project))
    }
}

#[cfg(test)]
mod tests {
    use super::ReviewSwarm;

    const REVIEW: &str = r#"
[workflows.review]
coordinator = "orchestrator"
workers = [{ slot = "tests", agent = "tests" }, { slot = "correctness", agent = "correctness" }]
concurrency = 1
aggregation = "review-findings"
"#;

    #[test]
    fn parses_the_review_workflow_and_project_scope() {
        let unrestricted = ReviewSwarm::parse(REVIEW).unwrap();
        assert!(unrestricted.allows("any-project"));
        assert_eq!(
            unrestricted.schedule.stages(),
            ["plan", "tests", "correctness", "synthesis"]
        );
        assert_eq!(unrestricted.schedule.concurrency, 1);

        let restricted = ReviewSwarm::parse(&format!(r#"{REVIEW}projects = ["allowed"]"#)).unwrap();
        assert!(restricted.allows("allowed"));
        assert!(!restricted.allows("another"));
        let disabled = ReviewSwarm::parse(&format!("{REVIEW}projects = []")).unwrap();
        assert!(!disabled.allows("allowed"));
    }

    #[test]
    fn rejects_unsupported_workflows_and_permissions() {
        for (existing, invalid) in [
            ("workflows.review", "workflows.other"),
            ("orchestrator", "reviewer"),
            ("review-findings", "collect"),
            ("concurrency = 1", "concurrency = 0"),
            ("concurrency = 1", "concurrency = 3"),
            ("slot = \"tests\"", "slot = \"correctness\""),
            ("agent = \"tests\"", "agent = \"other\""),
            (
                "slot = \"tests\", agent = \"tests\"",
                "slot = \"correctness\", agent = \"correctness\"",
            ),
        ] {
            assert!(
                ReviewSwarm::parse(&REVIEW.replace(existing, invalid)).is_err(),
                "{invalid}"
            );
        }
        for projects in [r#"["project", "project"]"#, r#"["project/outside"]"#] {
            assert!(ReviewSwarm::parse(&format!("{REVIEW}projects = {projects}")).is_err());
        }
    }
}
