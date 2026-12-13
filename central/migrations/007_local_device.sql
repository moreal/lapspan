ALTER TABLE pika_device_registry
    ADD COLUMN local_device boolean NOT NULL DEFAULT false,
    DROP CONSTRAINT pika_device_registry_projects_check,
    ADD CONSTRAINT pika_device_registry_projects_check
        CHECK (cardinality(projects) > 0 OR (local_device AND credential_digest IS NOT NULL));
