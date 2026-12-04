use axum::{
    Json,
    extract::{Path, Query, State},
    http::{HeaderMap, header},
    response::IntoResponse,
};
use pika_pi_queue::Queue;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgExecutor, PgPool, types::Json as DbJson};

use super::lock_issue;
use crate::{ApiError, Central, Reply, WorkspacePrincipal, check_identifier};

struct Owner {
    key: String,
    name: String,
    id: Option<String>,
}

struct AssignmentState {
    owner: Option<Owner>,
    version: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Assignment {
    assignee_id: Option<String>,
    assignee_name: Option<String>,
    assigned_to_me: bool,
    can_assign: bool,
    version: i64,
}

impl AssignmentState {
    fn public_view(self, account_key: Option<&str>) -> Assignment {
        let assigned_to_me = self
            .owner
            .as_ref()
            .is_some_and(|owner| Some(owner.key.as_str()) == account_key);
        let (assignee_id, assignee_name) = self
            .owner
            .map(|owner| (owner.id, Some(owner.name)))
            .unwrap_or_default();
        Assignment {
            assignee_id,
            assignee_name,
            assigned_to_me,
            can_assign: account_key.is_some(),
            version: self.version,
        }
    }
}

async fn state<'e>(
    database: impl PgExecutor<'e>,
    project: &str,
    issue: &str,
) -> Result<AssignmentState, ApiError> {
    let (version, key, name, id) = sqlx::query_as::<_, (i64, Option<String>, Option<String>, Option<String>)>(
        "SELECT i.assignment_version, a.account_key, COALESCE(m.display_name, a.assignee_name), m.id::text
         FROM pika_issues i
         LEFT JOIN pika_issue_assignments a ON (a.project_id, a.issue_id)=(i.project_id, i.id)
         LEFT JOIN pika_workspace_members m ON m.account_key=a.account_key
         WHERE i.project_id=$1 AND i.id=$2",
    )
    .bind(project)
    .bind(issue)
    .fetch_optional(database)
    .await?
    .ok_or(ApiError::NotFound)?;
    let owner = key.zip(name).map(|(key, name)| Owner { key, name, id });
    Ok(AssignmentState { owner, version })
}

pub(super) async fn read(
    pool: &PgPool,
    project: &str,
    issue: &str,
    principal: &WorkspacePrincipal,
) -> Result<Assignment, ApiError> {
    let key = match principal {
        WorkspacePrincipal::Account(account) => Some(account.key.as_str()),
        _ => None,
    };
    Ok(state(pool, project, issue).await?.public_view(key))
}

#[derive(Deserialize)]
#[serde(untagged)]
enum MemberSelection {
    Selected(String),
    Unassigned(()),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct TeamAssignment {
    version: i64,
    member_id: MemberSelection,
}

enum Change {
    Claim,
    Release,
    Assign(TeamAssignment),
}

fn is_member_id(id: &str) -> bool {
    id.len() == 36
        && id
            .bytes()
            .enumerate()
            .all(|(position, byte)| match position {
                8 | 13 | 18 | 23 => byte == b'-',
                _ => byte.is_ascii_hexdigit(),
            })
}

pub(super) async fn claim<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
) -> Reply {
    update(central, &project, &issue, &headers, Change::Claim).await
}

pub(super) async fn release<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
) -> Reply {
    update(central, &project, &issue, &headers, Change::Release).await
}

pub(super) async fn assign<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
    Json(assignment): Json<TeamAssignment>,
) -> Reply {
    update(
        central,
        &project,
        &issue,
        &headers,
        Change::Assign(assignment),
    )
    .await
}

async fn update<Q>(
    central: Central<Q>,
    project: &str,
    issue: &str,
    headers: &HeaderMap,
    change: Change,
) -> Reply {
    let principal = central.workspace_principal(headers)?;
    let WorkspacePrincipal::Account(account) = &principal else {
        return Err(ApiError::Unauthorized);
    };
    check_identifier(project)?;
    check_identifier(issue)?;
    let mut tx = central.reviews.pool().begin().await?;
    lock_issue(&mut tx, project, issue).await?;
    let mut current = state(&mut *tx, project, issue).await?;
    let current_key = current.owner.as_ref().map(|owner| owner.key.as_str());
    let (owner, expected_version, actor) = match change {
        Change::Assign(assignment) => {
            if assignment.version < 0 {
                return Err(ApiError::Invalid("invalid assignment version"));
            }
            let target = match assignment.member_id {
                MemberSelection::Selected(id) => {
                    if !is_member_id(&id) {
                        return Err(ApiError::Invalid("invalid workspace member ID"));
                    }
                    let (key, name, id) = sqlx::query_as::<_, (String, String, String)>(
                        "SELECT account_key, display_name, id::text FROM pika_workspace_members WHERE id=$1::text::uuid",
                    )
                    .bind(id)
                    .fetch_optional(&mut *tx)
                    .await?
                    .ok_or(ApiError::NotFound)?;
                    Some(Owner {
                        key,
                        name,
                        id: Some(id),
                    })
                }
                MemberSelection::Unassigned(()) => None,
            };
            (
                target,
                Some(assignment.version),
                Some(DbJson(principal.activity_actor())),
            )
        }
        Change::Claim | Change::Release => {
            if current_key.is_some_and(|key| key != account.key) {
                return Err(ApiError::Conflict);
            }
            let target = if matches!(change, Change::Claim) {
                let id = sqlx::query_scalar(
                    "SELECT id::text FROM pika_workspace_members WHERE account_key=$1",
                )
                .bind(&account.key)
                .fetch_optional(&mut *tx)
                .await?;
                Some(Owner {
                    key: account.key.clone(),
                    name: account.name.clone(),
                    id,
                })
            } else {
                None
            };
            (target, None, None)
        }
    };
    if current_key != owner.as_ref().map(|owner| owner.key.as_str()) {
        if expected_version.is_some_and(|version| version != current.version) {
            return Err(ApiError::Conflict);
        }
        if let Some(target) = &owner {
            sqlx::query(
                "INSERT INTO pika_issue_assignments (project_id, issue_id, account_key, assignee_name) VALUES ($1,$2,$3,$4)
                 ON CONFLICT (project_id, issue_id) DO UPDATE
                 SET account_key=EXCLUDED.account_key, assignee_name=EXCLUDED.assignee_name",
            )
            .bind(project)
            .bind(issue)
            .bind(&target.key)
            .bind(&target.name)
            .execute(&mut *tx)
            .await?;
            if target.key != account.key {
                sqlx::query(
                    "INSERT INTO pika_workspace_notifications
                        (account_key, project_id, issue_id, kind, created_at, actor_name)
                     VALUES ($1,$2,$3,'assignment',clock_timestamp(),$4)",
                )
                .bind(&target.key)
                .bind(project)
                .bind(issue)
                .bind(&account.name)
                .execute(&mut *tx)
                .await?;
            }
        } else {
            sqlx::query("DELETE FROM pika_issue_assignments WHERE project_id=$1 AND issue_id=$2")
                .bind(project)
                .bind(issue)
                .execute(&mut *tx)
                .await?;
        }
        let changed_name = owner
            .as_ref()
            .or(current.owner.as_ref())
            .map(|member| member.name.as_str());
        sqlx::query(
            "INSERT INTO pika_issue_assignment_events (project_id, issue_id, assigned, assignee_name, actor)
             VALUES ($1,$2,$3,$4,$5)",
        )
        .bind(project)
        .bind(issue)
        .bind(owner.is_some())
        .bind(changed_name.ok_or(ApiError::Storage)?)
        .bind(actor)
        .execute(&mut *tx)
        .await?;
        current.version = sqlx::query_scalar(
            "UPDATE pika_issues SET assignment_version=assignment_version+1
             WHERE project_id=$1 AND id=$2 RETURNING assignment_version",
        )
        .bind(project)
        .bind(issue)
        .fetch_one(&mut *tx)
        .await?;
        current.owner = owner;
    }
    tx.commit().await?;
    Ok(Json(current.public_view(Some(&account.key))).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MyIssuesQuery {
    after: Option<String>,
    #[serde(default)]
    include_closed: bool,
    blocked: Option<bool>,
}

pub(super) async fn my_issues<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Query(query): Query<MyIssuesQuery>,
    headers: HeaderMap,
) -> Reply {
    let WorkspacePrincipal::Account(account) = central.workspace_principal(&headers)? else {
        return Err(ApiError::Unauthorized);
    };
    let mut after = None;
    if let Some(cursor) = query.after.as_deref() {
        let (project, issue) = cursor
            .split_once('/')
            .ok_or(ApiError::Invalid("invalid My issues cursor"))?;
        check_identifier(project)?;
        check_identifier(issue)?;
        after = Some((project, issue));
    }
    let mut issues: Vec<DbJson<Value>> = sqlx::query_scalar(
        "SELECT jsonb_build_object('projectId', i.project_id, 'projectName', p.name, 'id', i.id,
            'title', i.title, 'issue_key', i.issue_key, 'status', i.status, 'priority', i.priority,
            'openBlockerCount', dependencies.open_blockers)
         FROM pika_issue_assignments a
         JOIN pika_issues i ON i.project_id=a.project_id AND i.id=a.issue_id
         JOIN pika_projects p ON p.id=a.project_id
         CROSS JOIN LATERAL (SELECT pika_issue_open_blocker_count(i.project_id, i.id, i.status) AS open_blockers) dependencies
         WHERE a.account_key=$1 AND ($2 OR i.status NOT IN ('done','canceled'))
           AND i.archived_at IS NULL
           AND ($3::text IS NULL OR (a.project_id,a.issue_id) > ($3,$4))
           AND ($5::boolean IS NULL OR (dependencies.open_blockers > 0) = $5)
         ORDER BY a.project_id,a.issue_id LIMIT 51",
    )
    .bind(&account.key)
    .bind(query.include_closed)
    .bind(after.map(|(project, _)| project))
    .bind(after.map(|(_, issue)| issue))
    .bind(query.blocked)
    .fetch_all(central.reviews.pool())
    .await?;
    let next = if issues.len() > 50 {
        issues.pop();
        issues.last().and_then(|item| {
            Some(format!(
                "{}/{}",
                item.0["projectId"].as_str()?,
                item.0["id"].as_str()?
            ))
        })
    } else {
        None
    };
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "issues": issues.into_iter().map(|item| item.0).collect::<Vec<_>>(),
            "nextCursor": next,
        })),
    )
        .into_response())
}
