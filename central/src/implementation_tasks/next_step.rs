use lapspan_domain::{
    external_agent::CLEANUP_NOTICE_MS,
    next_step::{Implementation, ImplementationState},
};
use serde::Deserialize;
use sqlx::types::Json;

use super::executors::POLL_WINDOW_SECONDS;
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
    at_ms: i64,
    task: Implementation,
}

pub(crate) async fn items<Q>(
    central: &Central<Q>,
    scope: &Scope<'_>,
) -> Result<Vec<Item>, ApiError> {
    let configured = central.implementation_executors.credentials();
    let rows = sqlx::query_scalar::<_, Json<Row>>(
        "WITH configured AS (
            SELECT * FROM unnest($1::text[],$2::text[],$3::bytea[]) AS file(project,executor_id,credential)
         ), active AS (
            SELECT project,executor_id,credential FROM configured
            UNION ALL
            SELECT project,executor_id,credential_digest FROM pika_implementation_executor_grants
            WHERE project NOT IN (SELECT project FROM configured)
         )
         SELECT jsonb_build_object(
            'id',task.id,'project',task.project,'projectName',project.name,
            'issueId',task.issue_id,'issueTitle',issue.title,'title',task.request->>'outcome','phase',task.phase,
            'atMs',(extract(epoch FROM task.created_at)*1000)::bigint,
            'task',jsonb_build_object(
                'state',task.state,
                'cancelRequested',task.cancel_requested,
                'openQuestion',task.observation->'question'->>'id' IS NOT NULL AND NOT EXISTS (
                    SELECT 1 FROM pika_implementation_task_answers answer
                    WHERE answer.task_id=task.id AND answer.question_id=task.observation->'question'->>'id'),
                'overBudget',COALESCE(jsonb_typeof(task.observation->'budgetHold')='object',false),
                'needsExecutor',NOT task.dispatched
                    AND NOT COALESCE(pika_implementation_has_pending_prerequisites(task.group_id,task.project),false)
                    AND (active.project IS NULL
                        OR COALESCE(binding.last_poll_at < statement_timestamp()-$4*interval '1 second',true)
                        OR COALESCE(task.local_request ?| binding.unsupported_task_fields,false)
                        OR pika_executor_model_check_blocks_dispatch(active.project,active.executor_id,active.credential)),
                'cleanupIncomplete',overdue.task_id IS NOT NULL,
                'executorConfigured',active.project IS NOT NULL,
                'settled',COALESCE(issue.status IN ('done','canceled') OR issue.archived_at IS NOT NULL
                        OR issue.duplicate_of_issue_id IS NOT NULL,false)
                    OR EXISTS (SELECT 1 FROM pika_implementation_tasks follow_up WHERE follow_up.follow_up_task_id=task.id)
                    OR EXISTS (SELECT 1 FROM pika_implementation_tasks rerun
                        WHERE rerun.retry_root_task_id=COALESCE(task.retry_root_task_id,task.id)
                          AND (rerun.created_at,rerun.id) > (task.created_at,task.id))))
         FROM pika_implementation_tasks task
         LEFT JOIN pika_projects project ON project.id=task.project
         LEFT JOIN pika_issues issue ON (issue.project_id,issue.id)=(task.project,task.issue_id)
         LEFT JOIN active ON active.project=task.project
         LEFT JOIN pika_implementation_executor_bindings binding
            ON (binding.project,binding.executor_id)=(active.project,active.executor_id)
         LEFT JOIN (SELECT DISTINCT task_id FROM pika_external_sessions session
                WHERE NOT released AND pika_external_cleanup_incomplete(session,$8)) overdue
            ON overdue.task_id=task.id
         WHERE (task.state IN ('queued','waiting','failed') OR overdue.task_id IS NOT NULL)
           AND ($5::text[] IS NULL OR task.id=ANY($5))
           AND ($5::text[] IS NOT NULL OR issue.id IS NOT NULL)
           AND ($6::text IS NULL OR task.project=$6)
           AND ($7::text IS NULL OR EXISTS (SELECT 1 FROM pika_issue_assignments assignment
                WHERE (assignment.project_id,assignment.issue_id,assignment.account_key)=(task.project,task.issue_id,$7)))",
    )
    .bind(configured.projects)
    .bind(configured.executors)
    .bind(configured.digests)
    .bind(POLL_WINDOW_SECONDS)
    .bind(scope.ids)
    .bind(scope.project)
    .bind(scope.assignee)
    .bind(CLEANUP_NOTICE_MS as i64)
    .fetch_all(central.reviews.pool())
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|Json(row)| {
            Some(Item {
                step: row.task.next_step()?,
                live: row.task.state != ImplementationState::Failed,
                id: row.id,
                kind: Kind::Implementation,
                project: row.project,
                project_name: row.project_name,
                issue_id: row.issue_id,
                issue_title: row.issue_title,
                title: row.title,
                phase: row.phase,
                reason: None,
                at_ms: row.at_ms,
            })
        })
        .collect())
}
