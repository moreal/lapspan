CREATE TABLE lapspan_research (
    project text PRIMARY KEY REFERENCES pika_projects(id) ON DELETE CASCADE,
    document jsonb NOT NULL,
    pending boolean NOT NULL DEFAULT FALSE,
    next_signal_at timestamptz
);

CREATE TABLE lapspan_research_dispatches (
    id text PRIMARY KEY,
    ordinal bigint GENERATED ALWAYS AS IDENTITY,
    project text NOT NULL REFERENCES lapspan_research(project) ON DELETE CASCADE,
    payload jsonb NOT NULL,
    cancelled boolean NOT NULL DEFAULT FALSE
);
CREATE INDEX lapspan_research_dispatch_project ON lapspan_research_dispatches(project);
