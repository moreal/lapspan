CREATE TABLE pika_research_spend (
    project text NOT NULL REFERENCES pika_projects(id),
    experiment text NOT NULL,
    cap_nano_usd bigint NOT NULL CHECK (cap_nano_usd BETWEEN 1 AND 9000000000000),
    closed boolean NOT NULL DEFAULT false,
    PRIMARY KEY (project, experiment)
);

CREATE TABLE pika_research_spend_jobs (
    project text NOT NULL,
    experiment text NOT NULL,
    job text NOT NULL,
    PRIMARY KEY (project, job),
    FOREIGN KEY (project, experiment) REFERENCES pika_research_spend(project, experiment)
);

CREATE INDEX pika_research_spend_jobs_experiment ON pika_research_spend_jobs(project, experiment);

CREATE VIEW pika_research_model_budget AS
SELECT hold.project, hold.experiment, hold.closed, hold.cap_nano_usd,
       COALESCE(ledger.committed, 0) AS committed
FROM pika_research_spend AS hold
LEFT JOIN LATERAL (
    SELECT SUM(COALESCE(request.cost_nano_usd, request.reserved_nano_usd)) AS committed
    FROM pika_research_spend_jobs AS job
    JOIN pika_model_requests AS request ON (request.project, request.run) = (job.project, job.job)
    WHERE (job.project, job.experiment) = (hold.project, hold.experiment)
) AS ledger ON true;

CREATE VIEW pika_project_model_budget AS
SELECT p.id AS project, p.budget_nano_usd, COALESCE(ledger.spent, 0) AS spent,
       COALESCE(ledger.reserved, 0) + COALESCE(research.reserved, 0) AS reserved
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
) AS research ON true;
