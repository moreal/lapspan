use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NextStep {
    Answer,
    RaiseBudget,
    FixRuntime,
    CheckCleanup,
    DecideAfterFailure,
    SubmitPlan,
    RevisePlan,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum ImplementationState {
    Queued,
    Running,
    Waiting,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Implementation {
    pub state: ImplementationState,
    pub cancel_requested: bool,
    pub open_question: bool,
    pub over_budget: bool,
    pub needs_executor: bool,
    pub executor_configured: bool,
    pub settled: bool,
    pub cleanup_incomplete: bool,
}

impl Implementation {
    pub fn next_step(&self) -> Option<NextStep> {
        if self.cleanup_incomplete {
            return Some(NextStep::CheckCleanup);
        }
        if self.cancel_requested {
            return None;
        }
        match self.state {
            ImplementationState::Waiting if self.open_question => Some(NextStep::Answer),
            ImplementationState::Waiting if self.over_budget => Some(NextStep::RaiseBudget),
            ImplementationState::Queued if self.needs_executor => Some(NextStep::FixRuntime),
            ImplementationState::Failed if self.settled => None,
            ImplementationState::Failed if self.executor_configured => {
                Some(NextStep::DecideAfterFailure)
            }
            ImplementationState::Failed => Some(NextStep::FixRuntime),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum ReviewPhase {
    Planning,
    Waiting,
    Reviewing,
    Synthesizing,
    Cancelling,
    Completed,
    Partial,
    Failed,
    Cancelled,
}

impl ReviewPhase {
    pub fn runs(self) -> bool {
        matches!(self, Self::Planning | Self::Reviewing | Self::Synthesizing)
    }

    pub fn incomplete(self) -> bool {
        matches!(self, Self::Partial | Self::Failed)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReviewObstacle {
    Workers,
    Budget,
    ModelRate,
    ModelAccess,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Review {
    pub phase: ReviewPhase,
    pub open_question: bool,
    pub obstacle: Option<ReviewObstacle>,
    pub settled: bool,
}

impl Review {
    pub fn next_step(&self) -> Option<NextStep> {
        let unblock = self.obstacle.map(|obstacle| match obstacle {
            ReviewObstacle::Budget | ReviewObstacle::ModelRate => NextStep::RaiseBudget,
            ReviewObstacle::Workers | ReviewObstacle::ModelAccess => NextStep::FixRuntime,
        });
        if self.phase == ReviewPhase::Waiting {
            self.open_question.then_some(NextStep::Answer)
        } else if self.phase.runs() {
            unblock
        } else if self.phase.incomplete() && !self.settled {
            unblock.or(Some(NextStep::DecideAfterFailure))
        } else {
            None
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Proposing,
    Draft,
    Reviewing,
    Held,
    Registered,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResearchPlan {
    pub status: SessionStatus,
    pub exists: bool,
    pub over_limit: bool,
    pub reviewed: bool,
}

impl ResearchPlan {
    pub fn next_step(&self) -> Option<NextStep> {
        match self.status {
            SessionStatus::Proposing | SessionStatus::Reviewing | SessionStatus::Registered => None,
            _ if self.exists && !self.over_limit && !self.reviewed => Some(NextStep::SubmitPlan),
            _ => Some(NextStep::RevisePlan),
        }
    }
}
