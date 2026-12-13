CREATE TABLE local_workspace_passkey (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    credential jsonb NOT NULL
);
