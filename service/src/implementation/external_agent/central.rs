use super::client::{Call, Client, loopback};
use crate::Outcome;
use crate::implementation::model_gateway::{GatewayConfig, valid_request_id};
use lapspan_domain::external_agent::SessionReport;
use reqwest::Method;
use serde_json::{Value, json};
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(5);

pub fn request_id(run_id: &str) -> Option<&str> {
    run_id
        .strip_prefix("task-")
        .filter(|request| valid_request_id(request))
}

pub struct Central {
    client: Client,
    project: String,
    executor: String,
    instance: String,
}

impl Central {
    pub fn configured(project: &str, instance: &str) -> Outcome<Option<Self>> {
        let Some(gateway) = GatewayConfig::from_env()? else {
            return Ok(None);
        };
        let account = gateway.central_account();
        let local = loopback(&account.url);
        Ok(Some(Self {
            client: Client::new(account.url, account.token, local)?,
            project: project.to_owned(),
            executor: account.executor,
            instance: instance.to_owned(),
        }))
    }

    fn put(&self, session: &str, action: &str, request: &str, mut body: Value) -> Call<()> {
        body["executorId"] = json!(self.executor);
        body["localInstance"] = json!(self.instance);
        body["localRequestId"] = json!(request);
        self.client
            .call(
                Method::PUT,
                &format!(
                    "/v1/project-executor/{}/external-sessions/{session}/{action}",
                    self.project
                ),
                &[],
                Some(&body),
                &[],
                TIMEOUT,
            )
            .map(|_| ())
    }

    pub fn reserve(&self, session: &str, request: &str, report: &SessionReport) -> Call<()> {
        self.put(session, "reservation", request, json!({"session":report}))
    }

    pub fn report(
        &self,
        session: &str,
        request: &str,
        revision: i64,
        report: &SessionReport,
    ) -> Call<()> {
        self.put(
            session,
            "report",
            request,
            json!({"revision":revision,"session":report}),
        )
    }
}
