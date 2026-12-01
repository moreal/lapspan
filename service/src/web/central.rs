use super::{Web, error_response, json_response};
use crate::{Outcome, project, valid_id};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
    response::Response,
};
use reqwest::{Client, Method, Url, redirect::Policy};
use serde_json::{Value, json};
use std::{env, fs, sync::Arc, time::Duration};

pub(super) struct Central {
    client: Client,
    origin: Url,
    project: String,
    token: String,
}

impl Central {
    pub(super) fn configure() -> Outcome<Option<Self>> {
        let (origin, project, token_file) = match (
            env::var("PIKA_CENTRAL_URL").ok(),
            env::var("PIKA_CENTRAL_PROJECT").ok(),
            env::var_os("PIKA_ADMIN_TOKEN_FILE"),
        ) {
            (None, None, None) => return Ok(None),
            (Some(origin), Some(project), Some(token_file)) => (origin, project, token_file),
            _ => return Err("Central reviews require PIKA_CENTRAL_URL, PIKA_CENTRAL_PROJECT and PIKA_ADMIN_TOKEN_FILE".into()),
        };
        let origin = Url::parse(&origin)?;
        let loopback = matches!(origin.host_str(), Some("127.0.0.1" | "[::1]"));
        let local_http = loopback
            && origin.scheme() == "http"
            && env::var("PIKA_CENTRAL_ALLOW_LOOPBACK_HTTP").as_deref() == Ok("1");
        if !(origin.scheme() == "https" || local_http)
            || origin.host().is_none()
            || !origin.username().is_empty()
            || origin.password().is_some()
            || origin.path() != "/"
            || origin.query().is_some()
            || origin.fragment().is_some()
            || !valid_id(&project)
        {
            return Err("Central reviews require an HTTPS origin and a valid project ID".into());
        }
        let token = fs::read_to_string(token_file)?.trim().to_owned();
        if token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("Invalid Central administrator token".into());
        }
        let client = Client::builder()
            .timeout(Duration::from_secs(8))
            .redirect(Policy::none())
            .build()?;
        Ok(Some(Self {
            client,
            origin,
            project,
            token,
        }))
    }

    async fn request(
        &self,
        path: &str,
        body: Option<Value>,
    ) -> Result<(StatusCode, Value), Response> {
        let method = if body.is_some() {
            Method::POST
        } else {
            Method::GET
        };
        self.send(method, path, body).await
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<(StatusCode, Value), Response> {
        let url = self.origin.join(path).expect("valid Central API path");
        let request = self.client.request(method, url);
        let request = match body {
            Some(value) => request.json(&value),
            None => request,
        };
        let response = request
            .bearer_auth(&self.token)
            .send()
            .await
            .map_err(|_| error_response(502, "Central review service is unavailable."))?;
        let status = response.status();
        if status == StatusCode::NOT_FOUND {
            return Err(error_response(404, "Review not found."));
        }
        if status == StatusCode::CONFLICT {
            return Err(error_response(
                409,
                "The review conflicts with an existing submission or state.",
            ));
        }
        if status == StatusCode::BAD_REQUEST {
            return Err(error_response(400, "Central rejected the review request."));
        }
        if !status.is_success() {
            return Err(error_response(
                502,
                "Central could not process the review request.",
            ));
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|_| error_response(502, "Central returned an invalid review response."))?;
        let value = if status == StatusCode::ACCEPTED && bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .map_err(|_| error_response(502, "Central returned an invalid review response."))?
        };
        Ok((status, value))
    }

    async fn import_issue(&self, id: &str, issue: &Value) -> Result<(), Response> {
        let project = format!("/v1/projects/{}", self.project);
        self.create_if_missing(&project, json!({"name":self.project}))
            .await?;
        let requirements = issue.get("acceptedRequirements").unwrap_or(issue);
        let description = requirements["goal"]
            .as_str()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| issue["title"].as_str().unwrap_or(id));
        self.create_if_missing(&format!("{project}/issues/{id}"), json!({
            "title":issue["title"],"description":description,"criteria":requirements["criteria"].as_str().unwrap_or(""),
        })).await
    }

    async fn create_if_missing(&self, path: &str, body: Value) -> Result<(), Response> {
        match self.send(Method::PUT, path, Some(body)).await {
            Ok(_) => Ok(()),
            Err(response) if response.status() == StatusCode::CONFLICT => Ok(()),
            Err(response) => Err(response),
        }
    }
}

async fn load_issue(web: &Arc<Web>, id: &str) -> Result<Value, Response> {
    if !valid_id(id) {
        return Err(error_response(404, "Issue not found."));
    }
    let app = web.app.clone();
    let id = id.to_owned();
    match tokio::task::spawn_blocking(move || app.database.issue(&id).map_err(|_| ())).await {
        Ok(Ok(Some(issue))) => Ok(issue),
        Ok(Ok(None)) => Err(error_response(404, "Issue not found.")),
        _ => Err(error_response(500, "Could not load issue.")),
    }
}

pub(super) async fn list(State(web): State<Arc<Web>>, Path(issue): Path<String>) -> Response {
    if let Err(response) = load_issue(&web, &issue).await {
        return response;
    }
    let Some(central) = &web.app.central else {
        return json_response(200, json!({"enabled":false,"reviews":[]}));
    };
    let path = format!("/v1/reviews?project={}&issue={issue}", central.project);
    match central.request(&path, None).await {
        Ok((_, reviews)) => json_response(200, json!({"enabled":true,"reviews":reviews})),
        Err(response) => response,
    }
}

pub(super) async fn submit(
    State(web): State<Arc<Web>>,
    Path(issue): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let local = match load_issue(&web, &issue).await {
        Ok(local) => local,
        Err(response) => return response,
    };
    let Some(central) = &web.app.central else {
        return error_response(404, "Central reviews are unavailable.");
    };
    let request_id = body["requestId"].as_str().unwrap_or("");
    let prompt = body["prompt"].as_str().unwrap_or("").trim();
    let id = format!("issue-{issue}-{request_id}");
    if !valid_id(request_id) || !valid_id(&id) || prompt.is_empty() || prompt.len() > 8192 {
        return error_response(400, "A review request ID and instructions are required.");
    }
    let Some(criteria) = review_criteria(&body) else {
        return error_response(
            400,
            "Provide up to eight distinct nonempty acceptance criteria of at most 512 bytes each.",
        );
    };
    let path = format!("/v1/reviews/{id}");
    match central.request(&path, None).await {
        Ok((_, review))
            if belongs(central, &review, &issue)
                && review["prompt"] == prompt
                && same_review_criteria(&review, &criteria) =>
        {
            if let Err(response) = central.import_issue(&issue, &local).await {
                return response;
            }
            return json_response(200, json!({"id":id}));
        }
        Ok(_) => return error_response(409, "The review ID is already in use."),
        Err(response) if response.status() == StatusCode::NOT_FOUND => {}
        Err(response) => return response,
    }
    let snapshot =
        tokio::task::spawn_blocking(|| project::snapshot().map_err(|error| error.to_string()))
            .await;
    let Ok(Ok((revision, patch))) = snapshot else {
        return error_response(
            409,
            "Could not capture a Git patch from the configured project.",
        );
    };
    let revision = revision.strip_prefix("commit:").unwrap_or(&revision);
    if !matches!(revision.len(), 40 | 64) || !revision.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return error_response(
            409,
            "The project requires a baseline Git commit before starting a Central review.",
        );
    }
    if let Err(response) = central.import_issue(&issue, &local).await {
        return response;
    }
    let payload = json!({"id":id,"project":central.project,"issueId":issue,"prompt":prompt,"revision":revision,"patch":patch,"criteria":criteria});
    match central.request("/v1/reviews", Some(payload)).await {
        Ok((status, result)) => json_response(status.as_u16(), result),
        Err(response) => response,
    }
}

fn review_criteria(body: &Value) -> Option<Vec<&str>> {
    let Some(criteria) = body.get("criteria") else {
        return Some(Vec::new());
    };
    let criteria = criteria.as_array()?;
    if criteria.len() > 8 {
        return None;
    }
    let mut normalized = Vec::with_capacity(criteria.len());
    for criterion in criteria {
        let criterion = criterion.as_str()?.trim();
        if criterion.is_empty() || criterion.len() > 512 || normalized.contains(&criterion) {
            return None;
        }
        normalized.push(criterion);
    }
    Some(normalized)
}

fn same_review_criteria(review: &Value, criteria: &[&str]) -> bool {
    review
        .get("criteria")
        .map_or(criteria.is_empty(), |authored| *authored == json!(criteria))
}

async fn load(web: &Arc<Web>, issue: &str, id: &str) -> Result<Value, Response> {
    load_issue(web, issue).await?;
    if !valid_id(id) {
        return Err(error_response(404, "Review not found."));
    }
    let central = web
        .app
        .central
        .as_ref()
        .ok_or_else(|| error_response(404, "Central reviews are unavailable."))?;
    let (_, result) = central.request(&format!("/v1/reviews/{id}"), None).await?;
    if !belongs(central, &result, issue) {
        return Err(error_response(404, "Review not found."));
    }
    Ok(result)
}

fn belongs(central: &Central, review: &Value, issue: &str) -> bool {
    review["project"] == central.project && review["issueId"] == issue
}

pub(super) async fn detail(
    State(web): State<Arc<Web>>,
    Path((issue, id)): Path<(String, String)>,
) -> Response {
    match load(&web, &issue, &id).await {
        Ok(review) => json_response(200, review),
        Err(response) => response,
    }
}

pub(super) async fn cancel(
    State(web): State<Arc<Web>>,
    Path((issue, id)): Path<(String, String)>,
) -> Response {
    if let Err(response) = load(&web, &issue, &id).await {
        return response;
    }
    let central = web.app.central.as_ref().expect("configured Central");
    match central
        .request(&format!("/v1/reviews/{id}/cancel"), Some(json!({})))
        .await
    {
        Ok((status, _)) => json_response(status.as_u16(), json!({"id":id})),
        Err(response) => response,
    }
}

pub(super) async fn answer(
    State(web): State<Arc<Web>>,
    Path((issue, id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    if let Err(response) = load(&web, &issue, &id).await {
        return response;
    }
    let (Some(question_id), Some(answer)) = (body["questionId"].as_str(), body["answer"].as_str())
    else {
        return error_response(400, "A review question ID and answer are required.");
    };
    let central = web.app.central.as_ref().expect("configured Central");
    let path = format!("/v1/tasks/{id}/answer");
    let payload = json!({"questionId": question_id, "answer": answer});
    match central.request(&path, Some(payload)).await {
        Ok((status, review)) if review["id"] == id && belongs(central, &review, &issue) => {
            json_response(status.as_u16(), review)
        }
        Ok(_) => error_response(502, "Central returned an invalid review response."),
        Err(response) => response,
    }
}

#[cfg(test)]
mod tests {
    use super::{review_criteria, same_review_criteria};
    use serde_json::json;

    #[test]
    fn review_criteria_normalize_without_reordering_and_compare_only_authored_criteria() {
        let draft = json!({"criteria": ["  Preserve saved settings  ", "Reject invalid input"]});
        let criteria = review_criteria(&draft).unwrap();
        assert_eq!(
            criteria,
            ["Preserve saved settings", "Reject invalid input"]
        );
        assert!(same_review_criteria(
            &json!({"criteria": criteria}),
            &criteria
        ));
        assert!(!same_review_criteria(
            &json!({"criteria": [criteria[1], criteria[0]]}),
            &criteria
        ));
        assert!(!same_review_criteria(&json!({}), &criteria));
        assert_eq!(review_criteria(&json!({})), Some(Vec::new()));
        assert!(same_review_criteria(
            &json!({"criterionResults": [{"criterion": "Planner proposal"}]}),
            &[]
        ));
    }

    #[test]
    fn review_criteria_reject_duplicates_invalid_shapes_and_oversized_utf8() {
        for body in [
            json!({"criteria": ["same", " same "]}),
            json!({"criteria": ["  "]}),
            json!({"criteria": [42]}),
            json!({"criteria": "plain"}),
            json!({"criteria": null}),
            json!({"criteria": ["é".repeat(257)]}),
            json!({"criteria": (0..9).map(|n| n.to_string()).collect::<Vec<_>>()}),
        ] {
            assert_eq!(review_criteria(&body), None, "{body}");
        }
        let largest = json!({"criteria": ["é".repeat(256)]});
        assert_eq!(review_criteria(&largest).unwrap()[0].len(), 512);
    }
}
