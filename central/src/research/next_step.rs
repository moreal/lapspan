use lapspan_domain::next_step::{NextStep, ResearchPlan};
use serde::Deserialize;
use sqlx::{PgPool, types::Json};

use crate::{
    ApiError,
    attention::{Item, Kind},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    id: String,
    project: String,
    project_name: String,
    title: String,
    phase: String,
    reason: Option<String>,
    at_ms: i64,
    plan: Option<ResearchPlan>,
}

pub(crate) async fn items(pool: &PgPool, project: Option<&str>) -> Result<Vec<Item>, ApiError> {
    let rows = sqlx::query_scalar::<_, Json<Row>>(
        "SELECT entry || jsonb_build_object('project',research.project,'projectName',project.name)
         FROM lapspan_research research JOIN pika_projects project ON project.id=research.project
         CROSS JOIN LATERAL (SELECT document->'view' AS view, COALESCE((
            SELECT jsonb_agg(DISTINCT job->'digest') FROM jsonb_array_elements(document->'jobs') job
            WHERE job->>'stage'='seal' AND job->'policy_version'=document->'policy_version'),'[]') AS reviewed) AS facts
         CROSS JOIN LATERAL (
            SELECT jsonb_build_object('id',session->'id','title',session->'title','phase',session->'status',
                'reason',session->'reason','atMs',COALESCE(session->'turns'->-1->'atMs','0'),
                'plan',jsonb_build_object('status',session->'status','exists',session ? 'plan',
                    'overLimit',COALESCE((session->'plan'->>'capNanoUsd')::numeric > (view->>'capNanoUsd')::numeric,false),
                    'reviewed',COALESCE(reviewed ? (session->>'digest'),false))) AS entry
            FROM jsonb_array_elements(view->'sessions') session WHERE session->>'status' IN ('draft','held')
            UNION ALL
            SELECT jsonb_build_object('id',experiment->'id','title',COALESCE(experiment->'plan'->'question',session->'title'),
                'phase',experiment->'status','reason',experiment->'finding'->'summary',
                'atMs',COALESCE(session->'turns'->-1->'atMs','0'))
            FROM jsonb_array_elements(view->'experiments') experiment
            JOIN jsonb_array_elements(view->'sessions') session
              ON session->>'id'=experiment->>'sessionId' AND session->'revision'=experiment->'revision'
             AND session->>'status'='registered'
            WHERE experiment->>'status'='held'
         ) entries
         WHERE $1::text IS NULL OR research.project=$1",
    )
    .bind(project)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|Json(row)| {
            let (kind, step) = match row.plan {
                Some(plan) => (Kind::ResearchSession, plan.next_step()?),
                None => (Kind::Experiment, NextStep::RevisePlan),
            };
            Some(Item {
                id: row.id,
                kind,
                project: row.project,
                project_name: Some(row.project_name),
                issue_id: None,
                issue_title: None,
                title: row.title,
                phase: row.phase,
                step,
                reason: row.reason,
                at_ms: row.at_ms,
                live: false,
            })
        })
        .collect())
}
