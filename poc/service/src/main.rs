mod implementation;
mod project;
mod web;

use serde_json::{Value, json};
use std::env;
use std::error::Error;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

type Outcome<T> = Result<T, Box<dyn Error>>;

fn command(mut process: Command, input: &[u8]) -> Outcome<String> {
    let label = process.get_program().to_string_lossy().into_owned();
    let mut child = process
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;
    child
        .stdin
        .take()
        .ok_or("missing process stdin")?
        .write_all(input)?;
    let output = child.wait_with_output()?;
    if !output.status.success() {
        return Err(format!(
            "{label} exited with {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stdout)
        )
        .into());
    }
    Ok(String::from_utf8(output.stdout)?)
}

fn sql(database: &Path, statement: &str) -> Outcome<String> {
    let mut process = Command::new("sqlite3");
    process.args(["-batch", "-bail"]).arg(database);
    command(process, format!(".timeout 5000\n{statement}\n").as_bytes())
}

fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

fn string(value: &Value, key: &str) -> Outcome<String> {
    Ok(value[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| format!("missing {key}"))?
        .to_owned())
}

fn list<'a>(value: &'a Value, key: &str) -> Outcome<&'a [Value]> {
    Ok(value[key]
        .as_array()
        .ok_or_else(|| format!("missing array {key}"))?)
}

fn load(database: &Path, id: &str) -> Outcome<Value> {
    let raw = sql(
        database,
        &format!("SELECT document FROM runs WHERE id={};", literal(id)),
    )?;
    if raw.trim().is_empty() {
        return Err(format!("unknown run {id}").into());
    }
    Ok(serde_json::from_str(&raw)?)
}

fn save(database: &Path, id: &str, previous: &str, run: &Value) -> Outcome<()> {
    let changed = sql(
        database,
        &format!(
            "UPDATE runs SET document={} WHERE id={} AND json_extract(document,'$.phase')={}; SELECT changes();",
            literal(&run.to_string()),
            literal(id),
            literal(previous)
        ),
    )?;
    if changed.trim() != "1" {
        return Err("run changed while processing phase".into());
    }
    Ok(())
}

fn checked_json(argv: &[String], input: &Value) -> Outcome<Value> {
    let (executable, args) = argv.split_first().ok_or("empty command")?;
    let mut process = Command::new(executable);
    process.args(args);
    let raw = command(process, &serde_json::to_vec(input)?)?;
    let result: Value = serde_json::from_str(&raw)?;
    if result.get("ok") == Some(&Value::Bool(false)) || result.get("error").is_some() {
        return Err(format!("runtime returned {result}").into());
    }
    Ok(result)
}

fn argv(name: &str) -> Outcome<Vec<String>> {
    let args: Vec<String> = serde_json::from_str(&env::var(name)?)?;
    if args
        .first()
        .is_none_or(|program| !Path::new(program).is_absolute())
    {
        return Err(format!("{name} must start with an absolute executable").into());
    }
    Ok(args)
}

struct Runtime {
    orchestrator: Vec<String>,
    workers: Value,
    hatchet: Vec<String>,
}

fn job_command(runtime: &Runtime, profile: &str, digest: &str) -> Outcome<Vec<String>> {
    let args: Vec<String> = serde_json::from_value(runtime.workers[profile].clone())?;
    let artifact = args
        .iter()
        .position(|arg| arg == "--artifact")
        .ok_or("missing artifact staging")?;
    if args.get(artifact + 2).map(String::as_str) != Some(digest) {
        return Err("worker artifact digest differs from submitted digest".into());
    }
    Ok(args)
}

fn unix_ms() -> Outcome<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

fn trace_context(request: &mut Value, run_id: &str, parent: &Value) {
    if run_id.len() == 32
        && run_id != "00000000000000000000000000000000"
        && run_id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        request["traceId"] = json!(run_id);
        if parent.is_string() {
            request["parentSpanId"] = parent.clone();
        }
    }
}

fn advance(database: &Path, id: &str, runtime: &Runtime) -> Outcome<Value> {
    let mut run = load(database, id)?;
    let phase = string(&run, "phase")?;
    let start = Instant::now();
    if run["startedAtMs"].is_null() && phase == "queued" {
        run["startedAtMs"] = json!(unix_ms()?);
    }
    let mut prompt = string(&run, "prompt")?;
    if let Some(requirements) = run["requirements"].as_object() {
        prompt.push_str("\n\nIssue requirements at submission:\n");
        prompt.push_str(&serde_json::to_string(requirements)?);
    }
    match phase.as_str() {
        "queued" => {
            let mut request = json!({
                "version":1,"command":"review","role":"orchestrator","phase":"plan","prompt":prompt
            });
            trace_context(&mut request, id, &Value::Null);
            let plan = checked_json(&runtime.orchestrator, &request)?;
            let actions = list(&plan, "actions")?;
            if actions.len() != 3 || actions[2]["type"] != "wait" {
                return Err("expected two delegations followed by wait".into());
            }
            let mut profiles = Vec::new();
            for action in &actions[..2] {
                if action["type"] != "delegate" {
                    return Err("expected delegation".into());
                }
                string(action, "scope")?;
                profiles.push(string(action, "profile")?);
            }
            profiles.sort();
            if profiles != ["correctness", "tests"] {
                return Err("expected two distinct review profiles".into());
            }
            run["plan"] = plan;
            run["phase"] = json!("delegated");
        }
        "delegated" => {
            let digest = string(&run, "patchSha256")?;
            let mut jobs = Vec::new();
            for action in &list(&run["plan"], "actions")?[..2] {
                let profile = string(action, "profile")?;
                let scope = string(action, "scope")?;
                let command = job_command(runtime, &profile, &digest)?;
                let parent = run["plan"]["toolEvents"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|event| {
                        event["name"] == "delegate" && event["request"]["profile"] == profile
                    })
                    .map(|event| &event["span"]["spanId"])
                    .unwrap_or(&run["plan"]["span"]["spanId"]);
                let mut input = json!({
                    "version":1,"command":"review","role":"reviewer","profile":profile,
                    "prompt":format!("{prompt}\n{scope}")
                });
                trace_context(&mut input, id, parent);
                jobs.push(
                    json!({"jobId":format!("{id}-{profile}"),"command":command,"input":input}),
                );
            }
            let dispatched = checked_json(&runtime.hatchet, &json!({"jobs":jobs}))?;
            let results = list(&dispatched, "results")?;
            if results.len() != jobs.len() {
                return Err("incorrect result count".into());
            }
            for (result, job) in results.iter().zip(&jobs) {
                for field in ["deviceId", "workerId", "runId", "taskId", "attemptId"] {
                    string(result, field)?;
                }
                let report = &result["result"]["report"];
                if result["jobId"] != job["jobId"] || report["profile"] != job["input"]["profile"] {
                    return Err("result identity mismatch".into());
                }
                list(report, "findings")?;
            }
            run["results"] = json!(results);
            run["phase"] = json!("reviewed");
        }
        "reviewed" => {
            let reports = list(&run, "results")?
                .iter()
                .map(|result| result["result"]["report"].clone())
                .collect::<Vec<_>>();
            let mut request = json!({
                "version":1,"command":"review","role":"orchestrator","phase":"synthesize",
                "prompt":prompt,"reports":reports
            });
            trace_context(&mut request, id, &run["plan"]["span"]["spanId"]);
            let final_turn = checked_json(&runtime.orchestrator, &request)?;
            let actions = list(&final_turn, "actions")?;
            if actions.len() != 1 || actions[0]["type"] != "finalize" {
                return Err("expected final review action".into());
            }
            list(&actions[0], "findings")?;
            run["review"] = actions[0].clone();
            run["finalTurn"] = final_turn;
            run["phase"] = json!("completed");
        }
        "completed" => return Ok(run),
        _ => return Err(format!("unsupported phase {phase}").into()),
    }
    run["phaseDurationMs"][&phase] = json!(start.elapsed().as_millis() as u64);
    if run["phase"] == "completed" {
        run["finishedAtMs"] = json!(unix_ms()?);
    }
    save(database, id, &phase, &run)?;
    Ok(run)
}

fn initialize(database: &Path) -> Outcome<()> {
    sql(
        database,
        "CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, document TEXT NOT NULL); CREATE TABLE IF NOT EXISTS issues(id TEXT PRIMARY KEY, document TEXT NOT NULL); CREATE TABLE IF NOT EXISTS issue_previews(id TEXT PRIMARY KEY, document TEXT NOT NULL, created_at_ms INTEGER NOT NULL);",
    )?;
    Ok(())
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 100 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn submit(
    database: &Path,
    id: &str,
    issue_id: &str,
    revision: &str,
    digest: &str,
    prompt: &str,
    requirements: Option<&Value>,
) -> Outcome<Value> {
    if prompt.trim().is_empty()
        || digest.len() != 64
        || !digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("expected SHA-256 and nonempty prompt".into());
    }
    let submission = json!({"id":id,"issueId":issue_id,"revision":revision,"patchSha256":digest,"prompt":prompt,"phase":"queued","requirements":requirements,"submittedAtMs":unix_ms()?});
    sql(
        database,
        &format!(
            "INSERT INTO runs VALUES ({}, {}) ON CONFLICT(id) DO NOTHING;",
            literal(id),
            literal(&submission.to_string())
        ),
    )?;
    let run = load(database, id)?;
    for field in ["revision", "patchSha256", "prompt"] {
        if submission[field] != run[field] {
            return Err("run ID conflicts with a different submission".into());
        }
    }
    Ok(run)
}

fn main() -> Outcome<()> {
    let args = env::args().skip(1).collect::<Vec<_>>();
    if let [operation, address, state, assets, profiles] = args.as_slice()
        && operation == "serve"
    {
        return web::serve(
            address,
            Path::new(state),
            Path::new(assets),
            Path::new(profiles),
        );
    }
    let [operation, database, id, rest @ ..] = args.as_slice() else {
        return Err("usage: pika-bootstrap-service submit|status|advance DATABASE RUN_ID [REVISION PATCH_SHA256 PROMPT], or serve ADDRESS STATE_DIR ASSETS PROFILES".into());
    };
    if !valid_id(id) {
        return Err("run ID must contain only ASCII letters, digits and hyphens".into());
    }
    let database = PathBuf::from(database);
    initialize(&database)?;
    let run = match (operation.as_str(), rest) {
        ("submit", [revision, digest, prompt]) => {
            submit(&database, id, id, revision, digest, prompt, None)?
        }
        ("status", []) => load(&database, id)?,
        ("advance", []) => {
            let worker = argv("PIKA_WORKER")?;
            let workers = json!({"correctness": worker, "tests": worker});
            advance(
                &database,
                id,
                &Runtime {
                    orchestrator: argv("PIKA_ORCHESTRATOR")?,
                    workers,
                    hatchet: argv("PIKA_HATCHET")?,
                },
            )?
        }
        _ => return Err("invalid operation or argument count".into()),
    };
    println!("{}", serde_json::to_string(&run)?);
    Ok(())
}
