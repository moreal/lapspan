use std::collections::HashMap;

use axum::{
    Json, Router,
    extract::{Query, State},
    http::HeaderMap,
    response::IntoResponse,
    routing::get,
};
use lapspan_domain::next_step::NextStep;
use lapspan_queue::Queue;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{
    ApiError, Central, Reply, WorkspacePrincipal, check_identifier, implementation_tasks, research,
    reviews,
};

const PAGE_SIZE: usize = 50;

pub(crate) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new().route("/v1/workspace/attention", get(list::<Q>))
}

#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Kind {
    Implementation,
    Review,
    ResearchSession,
    Experiment,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Item {
    pub id: String,
    pub kind: Kind,
    pub project: String,
    pub project_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issue_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issue_title: Option<String>,
    pub title: String,
    pub phase: String,
    pub step: NextStep,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub at_ms: i64,
    #[serde(skip)]
    pub live: bool,
}

impl Item {
    fn rank(&self) -> u8 {
        match self.step {
            NextStep::Answer => 0,
            _ if self.live => 1,
            _ => 2,
        }
    }

    fn position(&self) -> Position {
        Position(self.rank(), -self.at_ms, self.id.clone())
    }
}

#[derive(Eq, Ord, PartialEq, PartialOrd)]
struct Position(u8, i64, String);

impl Position {
    fn cursor(&self) -> String {
        format!("{}.{}.{}", self.0, self.1, self.2)
    }

    fn parse(cursor: &str) -> Option<Self> {
        let mut parts = cursor.splitn(3, '.');
        Some(Self(
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
            parts.next()?.to_owned(),
        ))
    }
}

#[derive(Default)]
pub(crate) struct Scope<'a> {
    pub ids: Option<&'a [String]>,
    pub project: Option<&'a str>,
    pub assignee: Option<&'a str>,
}

pub(crate) async fn task_steps<Q: Queue + Clone>(
    central: &Central<Q>,
    ids: &[String],
) -> Result<HashMap<String, NextStep>, ApiError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let scope = Scope {
        ids: Some(ids),
        ..Scope::default()
    };
    let mut items = implementation_tasks::next_step::items(central, &scope).await?;
    items.extend(reviews::next_step::items(central, &scope).await?);
    Ok(items.into_iter().map(|item| (item.id, item.step)).collect())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Filters {
    project: Option<String>,
    kind: Option<KindFilter>,
    assignee: Option<Assignee>,
    after: Option<String>,
}

#[derive(Clone, Copy, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
enum KindFilter {
    Implementation,
    Review,
    Research,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Assignee {
    Me,
}

async fn list<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Query(filters): Query<Filters>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    if let Some(project) = &filters.project {
        check_identifier(project)?;
    }
    let account = match (&filters.assignee, central.workspace_principal(&headers)?) {
        (None, _) => None,
        (Some(Assignee::Me), WorkspacePrincipal::Account(account)) => Some(account),
        _ => {
            return Err(ApiError::Invalid(
                "Sign in with Authentik to filter by your assignments.",
            ));
        }
    };
    let after = filters
        .after
        .as_deref()
        .map(|cursor| Position::parse(cursor).ok_or(ApiError::Invalid("invalid cursor")))
        .transpose()?;
    let scope = Scope {
        ids: None,
        project: filters.project.as_deref(),
        assignee: account.as_ref().map(|account| account.key.as_str()),
    };
    let wants = |kind| filters.kind.is_none_or(|selected| selected == kind);
    let mut items = Vec::new();
    if wants(KindFilter::Implementation) {
        items.extend(implementation_tasks::next_step::items(&central, &scope).await?);
    }
    if wants(KindFilter::Review) {
        items.extend(reviews::next_step::items(&central, &scope).await?);
    }
    if wants(KindFilter::Research) && account.is_none() {
        items.extend(research::next_step::items(central.reviews.pool(), scope.project).await?);
    }
    let total = items.len();
    items.sort_by_cached_key(Item::position);
    if let Some(after) = after {
        items.retain(|item| item.position() > after);
    }
    let more = items.len() > PAGE_SIZE;
    items.truncate(PAGE_SIZE);
    let next = more
        .then(|| items.last().map(|item| item.position().cursor()))
        .flatten();
    Ok(Json(json!({"items": items, "total": total, "nextCursor": next})).into_response())
}
