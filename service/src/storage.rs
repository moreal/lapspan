use super::{Cancellation, Outcome, command};
use serde_json::Value;
use std::path::PathBuf;
use std::process::Command;

const LAST_CHECK: &str = "$.implementationVerification.checks[#-1]";

pub trait Store: Send + Sync {
    fn new_id(&self) -> Outcome<String>;
    fn instance_id(&self) -> Outcome<String>;
    fn pending_runs(&self) -> Outcome<Vec<String>>;
    fn run(&self, id: &str) -> Outcome<Option<Value>>;
    fn insert_run(&self, id: &str, run: &Value) -> Outcome<bool>;
    fn save_run(&self, id: &str, previous_phase: &str, run: &Value) -> Outcome<()>;
    fn cancel_run(&self, id: &str, at_ms: u64) -> Outcome<Option<Value>>;
    fn answer_run(
        &self,
        id: &str,
        question: &str,
        answer: &str,
        at_ms: u64,
    ) -> Outcome<Option<Value>>;
    fn runs(&self) -> Outcome<Vec<Value>>;
    fn run_events(&self, id: &str, after: i64) -> Outcome<Option<Value>>;
    fn issue(&self, id: &str) -> Outcome<Option<Value>>;
    fn save_issue(&self, id: &str, issue: &Value, previous: Option<&Value>) -> Outcome<bool>;
    fn issues(&self) -> Outcome<Vec<Value>>;
    fn preview(&self, id: &str, cutoff: u64) -> Outcome<Option<Value>>;
    fn previews(&self, cutoff: u64) -> Outcome<Vec<Value>>;
    fn save_preview(&self, id: &str, preview: &Value, now: u64, cutoff: u64) -> Outcome<()>;
    fn consume_preview(
        &self,
        preview: &str,
        cutoff: u64,
        issue_id: &str,
        issue: &Value,
    ) -> Outcome<bool>;

    fn load_run(&self, id: &str) -> Outcome<Value> {
        self.run(id)?
            .ok_or_else(|| format!("unknown run {id}").into())
    }
}

pub struct SqliteStore {
    database: PathBuf,
    supervisor: Option<Cancellation>,
}

impl SqliteStore {
    pub fn open(database: PathBuf) -> Outcome<Self> {
        Self::open_with(database, None)
    }

    pub fn open_for_service(database: PathBuf, worker_fence: PathBuf) -> Outcome<Self> {
        Self::open_with(database, Some(Cancellation::for_service(worker_fence)))
    }

    fn open_with(database: PathBuf, supervisor: Option<Cancellation>) -> Outcome<Self> {
        let store = Self {
            database,
            supervisor,
        };
        initialize(&store)?;
        Ok(store)
    }

    fn query(&self, query: &str) -> Outcome<String> {
        let mut process = Command::new("sqlite3");
        process.args(["-batch", "-bail"]).arg(&self.database);
        let input = format!(".timeout 5000\n{query}\n");
        match &self.supervisor {
            Some(supervisor) => supervisor.command(process, input.as_bytes()),
            None => command(process, input.as_bytes()),
        }
    }

    fn changed(&self, statement: &str) -> Outcome<bool> {
        Ok(self
            .query(&format!("{statement}; SELECT changes();"))?
            .trim()
            == "1")
    }

    fn document(&self, query: &str) -> Outcome<Option<Value>> {
        let raw = self.query(query)?;
        if raw.trim().is_empty() {
            return Ok(None);
        }
        Ok(Some(serde_json::from_str(&raw)?))
    }

    fn documents(&self, query: &str) -> Outcome<Vec<Value>> {
        self.query(query)?
            .lines()
            .map(|line| Ok(serde_json::from_str(line)?))
            .collect()
    }
}

impl Store for SqliteStore {
    fn new_id(&self) -> Outcome<String> {
        Ok(self
            .query("SELECT lower(hex(randomblob(16)));")?
            .trim()
            .to_owned())
    }

    fn instance_id(&self) -> Outcome<String> {
        let identity = self.query("SELECT instance_id FROM service_metadata WHERE singleton=1;")?;
        let identity = identity.trim();
        if identity.len() != 32
            || !identity
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return Err("Invalid persistent service instance ID".into());
        }
        Ok(identity.to_owned())
    }

    fn pending_runs(&self) -> Outcome<Vec<String>> {
        Ok(self.query("SELECT id FROM runs WHERE json_extract(document,'$.phase') IN ('queued','delegated','reviewed') ORDER BY rowid;")?
            .lines().map(str::to_owned).collect())
    }

    fn run(&self, id: &str) -> Outcome<Option<Value>> {
        self.document(&format!(
            "SELECT document FROM runs WHERE id={};",
            literal(id)
        ))
    }

    fn insert_run(&self, id: &str, run: &Value) -> Outcome<bool> {
        self.changed(&format!(
            "INSERT INTO runs VALUES ({},{}) ON CONFLICT(id) DO NOTHING",
            literal(id),
            literal(&run.to_string())
        ))
    }

    fn save_run(&self, id: &str, previous_phase: &str, run: &Value) -> Outcome<()> {
        if !self.changed(&format!(
            "UPDATE runs SET document={} WHERE id={} AND json_extract(document,'$.phase')={}",
            literal(&run.to_string()),
            literal(id),
            literal(previous_phase)
        ))? {
            return Err("run changed while processing phase".into());
        }
        Ok(())
    }

    fn cancel_run(&self, id: &str, at_ms: u64) -> Outcome<Option<Value>> {
        self.document(&format!(
            "UPDATE runs SET document=json_set(
                CASE WHEN json_extract(document,'$.kind')='implementation'
                    AND json_extract(document,'{LAST_CHECK}.status')='running'
                THEN json_set(document,'{LAST_CHECK}.status','interrupted')
                ELSE document END,
                '$.phase','cancelled','$.finishedAtMs',{at_ms})
             WHERE id={} AND (
                 json_extract(document,'$.phase') IN ('queued','delegated','waiting')
                 OR (json_extract(document,'$.phase')='reviewed' AND json_extract(document,'$.kind') IS NOT 'implementation')
             ) RETURNING document;",
            literal(id)
        ))
    }

    fn answer_run(
        &self,
        id: &str,
        question: &str,
        answer: &str,
        at_ms: u64,
    ) -> Outcome<Option<Value>> {
        self.document(&format!(
            "UPDATE runs SET document=json_remove(json_set(document,'$.phase','queued','$.answers',
                json_insert(COALESCE(json_extract(document,'$.answers'),'[]'),'$[#]',
                  json_set(json_extract(document,'$.question'),'$.answer',{},'$.answeredAtMs',{at_ms}))), '$.question')
             WHERE id={} AND json_extract(document,'$.phase')='waiting'
               AND json_extract(document,'$.question.id')={} RETURNING document;",
            literal(answer), literal(id), literal(question)
        ))
    }

    fn runs(&self) -> Outcome<Vec<Value>> {
        self.documents("SELECT document FROM runs ORDER BY rowid DESC;")
    }

    fn run_events(&self, id: &str, after: i64) -> Outcome<Option<Value>> {
        let id = literal(id);
        self.document(&format!(
            "SELECT json_object('phase', json_extract(runs.document,'$.phase'),
             'events', json((SELECT json_group_array(json(event)) FROM
               (SELECT json_patch(
                  json_object('cursor',events.cursor,'phase',phase,'commitSha',commit_sha,'error',error),
                  CASE WHEN verification.cursor IS NOT NULL THEN json_object(
                    'kind','verification_progress','verification',json(verification.evidence))
                  WHEN progress.cursor IS NOT NULL THEN json_object(
                    'kind','review_progress','resultsCompleted',results_completed,'resultsFailed',results_failed)
                  ELSE '{{}}' END) AS event
                FROM run_events AS events
                LEFT JOIN run_event_review_progress AS progress ON progress.cursor=events.cursor
                LEFT JOIN run_event_verification_progress AS verification ON verification.cursor=events.cursor
                WHERE run_id={id} AND events.cursor>{after} ORDER BY events.cursor LIMIT 100))))
             FROM runs WHERE id={id};"
        ))
    }

    fn issue(&self, id: &str) -> Outcome<Option<Value>> {
        self.document(&format!(
            "SELECT document FROM issues WHERE id={};",
            literal(id)
        ))
    }

    fn save_issue(&self, id: &str, issue: &Value, previous: Option<&Value>) -> Outcome<bool> {
        let document = literal(&issue.to_string());
        let id = literal(id);
        match previous {
            Some(previous) => self.changed(&format!(
                "UPDATE issues SET document={document} WHERE id={id} AND document={}",
                literal(&previous.to_string())
            )),
            None => self.changed(&format!(
                "INSERT INTO issues VALUES ({id},{document}) ON CONFLICT(id) DO NOTHING"
            )),
        }
    }

    fn issues(&self) -> Outcome<Vec<Value>> {
        self.documents("SELECT document FROM issues ORDER BY rowid DESC;")
    }

    fn preview(&self, id: &str, cutoff: u64) -> Outcome<Option<Value>> {
        self.document(&format!(
            "SELECT document FROM issue_previews WHERE id={} AND created_at_ms>={cutoff};",
            literal(id)
        ))
    }

    fn previews(&self, cutoff: u64) -> Outcome<Vec<Value>> {
        self.documents(&format!(
            "SELECT document FROM issue_previews WHERE created_at_ms>={cutoff} ORDER BY rowid DESC;"
        ))
    }

    fn save_preview(&self, id: &str, preview: &Value, now: u64, cutoff: u64) -> Outcome<()> {
        self.query(&format!("BEGIN IMMEDIATE; DELETE FROM issue_previews WHERE created_at_ms<{cutoff}; INSERT INTO issue_previews VALUES ({},{},{now}); COMMIT;",
            literal(id), literal(&preview.to_string())))?;
        Ok(())
    }

    fn consume_preview(
        &self,
        preview: &str,
        cutoff: u64,
        issue_id: &str,
        issue: &Value,
    ) -> Outcome<bool> {
        let preview = literal(preview);
        let changes = self.query(&format!(
            "BEGIN IMMEDIATE;
             INSERT INTO issues SELECT {},{} FROM issue_previews WHERE id={preview} AND created_at_ms>={cutoff};
             SELECT changes();
             DELETE FROM issue_previews WHERE id={preview};
             COMMIT;", literal(issue_id), literal(&issue.to_string())
        ))?;
        Ok(changes.trim() == "1")
    }
}

fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

fn initialize(store: &SqliteStore) -> Outcome<()> {
    store.query(&format!(
        "BEGIN IMMEDIATE;
         CREATE TABLE IF NOT EXISTS service_metadata(
             singleton INTEGER PRIMARY KEY CHECK(singleton=1),
             instance_id TEXT NOT NULL CHECK(length(instance_id)=32 AND instance_id NOT GLOB '*[^0-9a-f]*')
         );
         INSERT INTO service_metadata(singleton, instance_id) VALUES(1, lower(hex(randomblob(16))))
             ON CONFLICT(singleton) DO NOTHING;
         CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, document TEXT NOT NULL); CREATE TABLE IF NOT EXISTS issues(id TEXT PRIMARY KEY, document TEXT NOT NULL); CREATE TABLE IF NOT EXISTS issue_previews(id TEXT PRIMARY KEY, document TEXT NOT NULL, created_at_ms INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS run_events(
             cursor INTEGER PRIMARY KEY AUTOINCREMENT,
             run_id TEXT NOT NULL,
             phase TEXT NOT NULL,
             commit_sha TEXT,
             error TEXT
         );
         CREATE INDEX IF NOT EXISTS run_events_run_cursor ON run_events(run_id, cursor);
         CREATE TABLE IF NOT EXISTS run_event_review_progress(
             cursor INTEGER PRIMARY KEY REFERENCES run_events(cursor) ON DELETE CASCADE,
             results_completed INTEGER NOT NULL,
             results_failed INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS run_event_verification_progress(
             cursor INTEGER PRIMARY KEY REFERENCES run_events(cursor) ON DELETE CASCADE,
             evidence TEXT NOT NULL
         );
         CREATE TRIGGER IF NOT EXISTS record_run_submission AFTER INSERT ON runs BEGIN
             INSERT INTO run_events(run_id, phase, commit_sha, error)
             VALUES(new.id, json_extract(new.document,'$.phase'), json_extract(new.document,'$.commitSha'), json_extract(new.document,'$.error'));
         END;
         DROP TRIGGER IF EXISTS record_run_phase;
         CREATE TRIGGER IF NOT EXISTS record_run_phase_or_verification AFTER UPDATE OF document ON runs
         WHEN json_extract(new.document,'$.phase') IS NOT json_extract(old.document,'$.phase')
             OR (json_extract(new.document,'$.kind')='implementation'
                 AND json_type(new.document,'{LAST_CHECK}')='object'
                 AND json_extract(new.document,'{LAST_CHECK}') IS NOT json_extract(old.document,'{LAST_CHECK}'))
         BEGIN
             INSERT INTO run_events(run_id, phase, commit_sha, error)
             VALUES(new.id, json_extract(new.document,'$.phase'), json_extract(new.document,'$.commitSha'), json_extract(new.document,'$.error'));
             INSERT INTO run_event_verification_progress(cursor, evidence)
             SELECT last_insert_rowid(), (
                 SELECT json_group_object(key, value)
                 FROM json_each(new.document,'{LAST_CHECK}')
                 WHERE key IN ('id','status','attempt','startedAtMs','durationMs','revision','resultTree','patchSha256')
             )
             WHERE json_extract(new.document,'$.kind')='implementation'
                 AND json_type(new.document,'{LAST_CHECK}')='object'
                 AND json_extract(new.document,'{LAST_CHECK}') IS NOT json_extract(old.document,'{LAST_CHECK}');
         END;
         CREATE TRIGGER IF NOT EXISTS record_run_review_progress AFTER UPDATE OF document ON runs
         WHEN json_extract(new.document,'$.kind') IS NOT 'implementation'
             AND json_extract(old.document,'$.phase')='delegated'
             AND json_extract(new.document,'$.phase')='delegated'
             AND (
                 COALESCE(json_array_length(new.document,'$.results'),0) > COALESCE(json_array_length(old.document,'$.results'),0)
                 OR COALESCE(json_array_length(new.document,'$.reviewFailures'),0) > COALESCE(json_array_length(old.document,'$.reviewFailures'),0)
             ) BEGIN
             INSERT INTO run_events(run_id, phase, commit_sha, error) VALUES(new.id, 'delegated', NULL, NULL);
             INSERT INTO run_event_review_progress(cursor, results_completed, results_failed)
             VALUES(last_insert_rowid(), COALESCE(json_array_length(new.document,'$.results'),0),
                    COALESCE(json_array_length(new.document,'$.reviewFailures'),0));
         END;
         CREATE TRIGGER IF NOT EXISTS record_run_implementation_review_progress AFTER UPDATE OF document ON runs
         WHEN json_extract(new.document,'$.kind')='implementation'
             AND json_extract(old.document,'$.phase')='delegated'
             AND json_extract(new.document,'$.phase')='delegated'
             AND COALESCE(json_array_length(new.document,'$.implementationReviews'),0)
                 > COALESCE(json_array_length(old.document,'$.implementationReviews'),0)
         BEGIN
             INSERT INTO run_events(run_id, phase, commit_sha, error) VALUES(new.id, 'delegated', NULL, NULL);
             INSERT INTO run_event_review_progress(cursor, results_completed, results_failed)
             SELECT last_insert_rowid(),
                    count(*) FILTER (WHERE json_type(value,'$.approved')='true'),
                    count(*) FILTER (WHERE json_type(value,'$.approved')='false')
             FROM json_each(new.document,'$.implementationReviews');
         END;
         INSERT INTO run_events(run_id, phase, commit_sha, error)
         SELECT id, json_extract(document,'$.phase'), json_extract(document,'$.commitSha'), json_extract(document,'$.error')
         FROM runs WHERE NOT EXISTS (SELECT 1 FROM run_events WHERE run_id = runs.id);
         COMMIT;",
    ))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn review_checkpoints_add_resumable_events_without_rewriting_phase_history() {
        let path = std::env::temp_dir().join(format!(
            "pika-review-progress-store-{}.sqlite",
            std::process::id()
        ));
        let database = SqliteStore::open(path.clone()).unwrap();
        let review = database.new_id().unwrap();
        database
            .insert_run(&review, &json!({"phase":"queued"}))
            .unwrap();
        let mut run = json!({"phase":"delegated"});
        database.save_run(&review, "queued", &run).unwrap();
        let original = database.run_events(&review, 0).unwrap().unwrap();
        assert_eq!(original["events"].as_array().unwrap().len(), 2);
        assert!(original["events"][1].get("kind").is_none());
        let after = original["events"][1]["cursor"].as_i64().unwrap();

        database
            .query("DROP TRIGGER record_run_review_progress; DROP TRIGGER IF EXISTS record_run_implementation_review_progress; DROP TABLE run_event_review_progress;")
            .unwrap();
        let database = SqliteStore::open(path.clone()).unwrap();
        assert_eq!(database.run_events(&review, 0).unwrap().unwrap(), original);
        run["results"] = json!([{"jobId":"correctness"}]);
        database.save_run(&review, "delegated", &run).unwrap();
        database.save_run(&review, "delegated", &run).unwrap();
        let events = database.run_events(&review, after).unwrap().unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 1);
        let checkpoint = &events["events"][0];
        let after = checkpoint["cursor"].as_i64().unwrap();
        assert_eq!(
            checkpoint,
            &json!({"cursor":after,"phase":"delegated","commitSha":null,"error":null,
            "kind":"review_progress","resultsCompleted":1,"resultsFailed":0})
        );

        let database = SqliteStore::open(path.clone()).unwrap();
        assert_eq!(database.load_run(&review).unwrap(), run);
        run["reviewFailures"] = json!([{"jobId":"tests"}]);
        database.save_run(&review, "delegated", &run).unwrap();
        run["phase"] = json!("reviewed");
        database.save_run(&review, "delegated", &run).unwrap();
        let events = database.run_events(&review, after).unwrap().unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 2);
        assert_eq!(events["events"][0]["kind"], "review_progress");
        assert_eq!(events["events"][0]["resultsCompleted"], 1);
        assert_eq!(events["events"][0]["resultsFailed"], 1);
        assert_eq!(events["events"][1]["phase"], "reviewed");
        assert!(events["events"][1].get("kind").is_none());

        let implementation = database.new_id().unwrap();
        let mut run = json!({"kind":"implementation","phase":"delegated"});
        database.insert_run(&implementation, &run).unwrap();
        run["results"] = json!([{"jobId":"correctness"}]);
        database
            .save_run(&implementation, "delegated", &run)
            .unwrap();
        let events = database.run_events(&implementation, 0).unwrap().unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 1);
        assert!(events["events"][0].get("kind").is_none());

        let after = events["events"][0]["cursor"].as_i64().unwrap();
        run["implementationReviews"] = json!([{"focus":"correctness","approved":true}]);
        database
            .save_run(&implementation, "delegated", &run)
            .unwrap();
        let events = database
            .run_events(&implementation, after)
            .unwrap()
            .unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 1);
        let progress = &events["events"][0];
        assert_eq!(progress["kind"], "review_progress");
        assert_eq!(progress["resultsCompleted"], 1);
        assert_eq!(progress["resultsFailed"], 0);
        let after = progress["cursor"].as_i64().unwrap();

        let database = SqliteStore::open(path.clone()).unwrap();
        assert_eq!(database.load_run(&implementation).unwrap(), run);
        database
            .save_run(&implementation, "delegated", &run)
            .unwrap();
        run["implementationReviews"]
            .as_array_mut()
            .unwrap()
            .push(json!({"focus":"tests","approved":false}));
        database
            .save_run(&implementation, "delegated", &run)
            .unwrap();
        let events = database
            .run_events(&implementation, after)
            .unwrap()
            .unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 1);
        let progress = &events["events"][0];
        assert_eq!(
            progress,
            &json!({"cursor":progress["cursor"],"phase":"delegated","commitSha":null,"error":null,
                    "kind":"review_progress","resultsCompleted":1,"resultsFailed":1})
        );
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn verification_attempt_events_resume_and_include_interruption_in_terminal_cancellation() {
        let path = std::env::temp_dir().join(format!(
            "pika-verification-progress-store-{}.sqlite",
            std::process::id()
        ));
        let database = SqliteStore::open(path.clone()).unwrap();
        let id = database.new_id().unwrap();
        let mut run = json!({"kind":"implementation","phase":"delegated"});
        database.insert_run(&id, &run).unwrap();
        let initial = database.run_events(&id, 0).unwrap().unwrap();
        let cursor = initial["events"][0]["cursor"].as_i64().unwrap();
        database.query(
            "DROP TRIGGER IF EXISTS record_run_phase_or_verification;
             DROP TABLE IF EXISTS run_event_verification_progress;
             CREATE TRIGGER IF NOT EXISTS record_run_phase AFTER UPDATE OF document ON runs
             WHEN json_extract(new.document,'$.phase') IS NOT json_extract(old.document,'$.phase') BEGIN
                 INSERT INTO run_events(run_id, phase, commit_sha, error)
                 VALUES(new.id, json_extract(new.document,'$.phase'), json_extract(new.document,'$.commitSha'), json_extract(new.document,'$.error'));
             END;",
        ).unwrap();
        let database = SqliteStore::open(path.clone()).unwrap();
        assert_eq!(database.run_events(&id, 0).unwrap().unwrap(), initial);

        let first_attempt = json!({"id":"style","status":"running","attempt":1,"startedAtMs":20,
            "revision":"base","resultTree":"candidate","patchSha256":"patch"});
        run["implementationVerification"] = json!({"checks":[first_attempt.clone()]});
        run["implementationVerification"]["checks"][0]["output"] = json!("untrusted check output");
        database.save_run(&id, "delegated", &run).unwrap();
        database.save_run(&id, "delegated", &run).unwrap();
        let events = database.run_events(&id, cursor).unwrap().unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 1);
        let progress = &events["events"][0];
        assert_eq!(progress["kind"], "verification_progress");
        assert_eq!(progress["verification"], first_attempt);
        let cursor = progress["cursor"].as_i64().unwrap();

        run["implementationVerification"]["checks"][0]["status"] = json!("interrupted");
        database.save_run(&id, "delegated", &run).unwrap();
        let next_attempt = json!({"id":"style","status":"running","attempt":2,"startedAtMs":40,
            "revision":"base","resultTree":"candidate","patchSha256":"patch"});
        run["implementationVerification"]["checks"]
            .as_array_mut()
            .unwrap()
            .push(next_attempt.clone());
        database.save_run(&id, "delegated", &run).unwrap();
        let events = database.run_events(&id, cursor).unwrap().unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 2);
        assert_eq!(events["events"][0]["verification"]["status"], "interrupted");
        assert_eq!(events["events"][1]["verification"], next_attempt);
        let cursor = events["events"][1]["cursor"].as_i64().unwrap();

        let cancelled = database.cancel_run(&id, 65).unwrap().unwrap();
        let last = &cancelled["implementationVerification"]["checks"][1];
        assert_eq!(last["status"], "interrupted");
        assert!(last.get("durationMs").is_none());
        assert!(database.cancel_run(&id, 66).unwrap().is_none());
        assert!(database.save_run(&id, "delegated", &run).is_err());
        assert_eq!(database.load_run(&id).unwrap(), cancelled);
        let events = database.run_events(&id, cursor).unwrap().unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 1);
        assert_eq!(events["events"][0]["phase"], "cancelled");
        assert_eq!(events["events"][0]["kind"], "verification_progress");
        assert_eq!(&events["events"][0]["verification"], last);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn cancellation_records_one_event_and_cannot_cross_the_application_boundary() {
        let path =
            std::env::temp_dir().join(format!("pika-cancel-store-{}.sqlite", std::process::id()));
        let database = SqliteStore::open(path.clone()).unwrap();
        let queued = database.new_id().unwrap();
        let reviewed = database.new_id().unwrap();
        database
            .insert_run(&queued, &json!({"phase":"queued","kind":"implementation"}))
            .unwrap();
        database
            .insert_run(
                &reviewed,
                &json!({"phase":"reviewed","kind":"implementation"}),
            )
            .unwrap();

        let cancelled = database.cancel_run(&queued, 42).unwrap().unwrap();
        assert_eq!(cancelled["phase"], "cancelled");
        assert_eq!(cancelled["finishedAtMs"], 42);
        assert!(database.cancel_run(&queued, 43).unwrap().is_none());
        assert!(
            database
                .save_run(&queued, "queued", &json!({"phase":"delegated"}))
                .is_err()
        );
        assert!(database.cancel_run(&reviewed, 44).unwrap().is_none());
        assert_eq!(database.load_run(&reviewed).unwrap()["phase"], "reviewed");

        let events = database.run_events(&queued, 0).unwrap().unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 2);
        assert_eq!(events["events"][1]["phase"], "cancelled");
        assert!(!database.pending_runs().unwrap().contains(&queued));
        std::fs::remove_file(path).unwrap();
    }
}
