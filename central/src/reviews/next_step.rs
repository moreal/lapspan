use std::collections::HashMap;

use lapspan_domain::next_step::{Review, ReviewObstacle, ReviewPhase};
use lapspan_queue::{JobSnapshot, JobState, Queue};
use serde::Deserialize;
use sqlx::types::Json;

use super::{
    ReviewWorkerAvailability, Schedule, WorkerWait, child_id, model_failure, review_stages,
};
use crate::{
    ApiError, Central,
    attention::{Item, Kind, Scope},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    id: String,
    project: String,
    project_name: Option<String>,
    issue_id: Option<String>,
    issue_title: Option<String>,
    title: String,
    phase: String,
    review_phase: ReviewPhase,
    at_ms: i64,
    open_question: bool,
    settled: bool,
    schedule: Option<Schedule>,
    round: i16,
    wake_round: i16,
}

pub(crate) async fn items<Q: Queue + Clone>(
    central: &Central<Q>,
    scope: &Scope<'_>,
) -> Result<Vec<Item>, ApiError> {
    let rows = sqlx::query_scalar::<_, Json<Row>>(
        "SELECT jsonb_build_object(
            'id',review.id,'project',review.request->>'project','projectName',project.name,
            'issueId',review.issue_id,'issueTitle',issue.title,
            'title',COALESCE(review.request->'task'->>'outcome',review.request->>'prompt'),
            'phase',review.phase,'reviewPhase',review.phase,
            'atMs',(extract(epoch FROM review.created_at)*1000)::bigint,
            'openQuestion',EXISTS (SELECT 1 FROM pika_review_questions question
                WHERE question.workflow_id=review.id AND question.round=review.plan_round+1 AND question.answer IS NULL),
            'settled',COALESCE(issue.status IN ('done','canceled') OR issue.archived_at IS NOT NULL
                    OR issue.duplicate_of_issue_id IS NOT NULL,false)
                OR EXISTS (SELECT 1 FROM pika_implementation_remote_reviews link WHERE link.review_id=review.id)
                OR EXISTS (SELECT 1 FROM pika_review_workflows rerun
                    WHERE rerun.issue_project=review.issue_project AND rerun.issue_id=review.issue_id
                      AND rerun.request->>'retryOf'=review.id),
            'schedule',review.swarm_schedule,'round',review.plan_round,'wakeRound',review.wake_round)
         FROM pika_review_workflows review
         LEFT JOIN pika_projects project ON project.id=review.request->>'project'
         LEFT JOIN pika_issues issue ON (issue.project_id,issue.id)=(review.issue_project,review.issue_id)
         WHERE review.phase IN ('planning','reviewing','synthesizing','waiting','failed','partial')
           AND ($1::text[] IS NULL OR review.id=ANY($1))
           AND ($1::text[] IS NOT NULL OR issue.id IS NOT NULL)
           AND ($2::text IS NULL OR review.request->>'project'=$2)
           AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM pika_issue_assignments assignment
                WHERE (assignment.project_id,assignment.issue_id,assignment.account_key)=(review.issue_project,review.issue_id,$3)))",
    )
    .bind(scope.ids)
    .bind(scope.project)
    .bind(scope.assignee)
    .fetch_all(central.reviews.pool())
    .await?;
    let mut workers = HashMap::new();
    let mut items = Vec::new();
    for Json(row) in rows {
        let inspect = row.review_phase.runs() || row.review_phase.incomplete() && !row.settled;
        let obstacle = if inspect {
            obstacle(central, &row, &mut workers).await?
        } else {
            None
        };
        let review = Review {
            phase: row.review_phase,
            open_question: row.open_question,
            obstacle,
            settled: row.settled,
        };
        if let Some(step) = review.next_step() {
            items.push(Item {
                step,
                live: !row.review_phase.incomplete(),
                id: row.id,
                kind: Kind::Review,
                project: row.project,
                project_name: row.project_name,
                issue_id: row.issue_id,
                issue_title: row.issue_title,
                title: row.title,
                phase: row.phase,
                reason: None,
                at_ms: row.at_ms,
            });
        }
    }
    Ok(items)
}

async fn obstacle<Q: Queue + Clone>(
    central: &Central<Q>,
    row: &Row,
    workers: &mut HashMap<String, ReviewWorkerAvailability>,
) -> Result<Option<ReviewObstacle>, ApiError> {
    let unscheduled = Schedule::default();
    let schedule = row.schedule.as_ref().unwrap_or(&unscheduled);
    for stage in review_stages(schedule, row.round, row.wake_round) {
        let Some(job) = central.queue.inspect(&child_id(&row.id, &stage)).await? else {
            continue;
        };
        if !row.review_phase.runs() {
            if let Some(failure) = failed_model(&job) {
                return Ok(Some(failure));
            }
            continue;
        }
        if job.state == JobState::Blocked {
            return Ok(Some(ReviewObstacle::Budget));
        }
        if job.state != JobState::Queued {
            continue;
        }
        if !workers.contains_key(&row.project) {
            let available = ReviewWorkerAvailability::load(central, &row.project).await?;
            workers.insert(row.project.clone(), available);
        }
        if matches!(
            workers[&row.project].wait(&job.job.profile, &job.job.required_capabilities),
            WorkerWait::NoOnlineWorkers
                | WorkerWait::NoMatchingWorker
                | WorkerWait::ModelCheckFailed
        ) {
            return Ok(Some(ReviewObstacle::Workers));
        }
    }
    Ok(None)
}

fn failed_model(job: &JobSnapshot) -> Option<ReviewObstacle> {
    match model_failure(job.attempts.last()?)? {
        "model_rate_missing" => Some(ReviewObstacle::ModelRate),
        _ => Some(ReviewObstacle::ModelAccess),
    }
}
