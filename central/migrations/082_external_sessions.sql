CREATE TABLE pika_external_sessions (
    project text NOT NULL REFERENCES pika_projects(id),
    id text NOT NULL,
    task_id text NOT NULL REFERENCES pika_implementation_tasks(id),
    cap_nano_usd bigint NOT NULL CHECK (cap_nano_usd > 0),
    cost_nano_usd bigint CHECK (cost_nano_usd >= 0),
    revision bigint NOT NULL DEFAULT 0,
    released boolean NOT NULL DEFAULT false,
    report jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (project, id)
);

CREATE INDEX pika_external_sessions_task ON pika_external_sessions(task_id, created_at);
CREATE INDEX pika_external_sessions_open ON pika_external_sessions(project) WHERE NOT released;

CREATE TABLE pika_external_follow_ups (
    task_id text NOT NULL REFERENCES pika_implementation_tasks(id),
    request_id text NOT NULL,
    message text NOT NULL,
    state text NOT NULL DEFAULT 'pending',
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (task_id, request_id)
);

CREATE FUNCTION pika_external_cleanup_incomplete(session pika_external_sessions, notice_ms bigint)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT NOT session.released AND COALESCE(
        (extract(epoch FROM statement_timestamp()) * 1000)::bigint
            - (session.report->>'cleanupSinceMs')::bigint >= notice_ms, false)
$$;

ALTER TABLE pika_implementation_executor_bindings ADD COLUMN external_agent jsonb;

CREATE OR REPLACE VIEW pika_project_model_budget AS
SELECT p.id AS project, p.budget_nano_usd,
       COALESCE(ledger.spent, 0) + COALESCE(external.spent, 0) AS spent,
       COALESCE(ledger.reserved, 0) + COALESCE(research.reserved, 0) + COALESCE(external.reserved, 0) AS reserved
FROM pika_projects AS p
LEFT JOIN LATERAL (
    SELECT SUM(cost_nano_usd) AS spent,
           SUM(reserved_nano_usd) FILTER (WHERE cost_nano_usd IS NULL) AS reserved
    FROM pika_model_requests
    WHERE project = p.id
) AS ledger ON true
LEFT JOIN LATERAL (
    SELECT SUM(GREATEST(0, cap_nano_usd - committed)) AS reserved
    FROM pika_research_model_budget
    WHERE project = p.id AND NOT closed
) AS research ON true
LEFT JOIN LATERAL (
    SELECT SUM(cost_nano_usd) AS spent,
           SUM(cap_nano_usd) FILTER (WHERE cost_nano_usd IS NULL) AS reserved
    FROM pika_external_sessions
    WHERE project = p.id
) AS external ON true;
