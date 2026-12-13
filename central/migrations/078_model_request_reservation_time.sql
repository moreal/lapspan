ALTER TABLE pika_model_requests ADD COLUMN reserved_at timestamptz;
ALTER TABLE pika_model_requests ALTER COLUMN reserved_at SET DEFAULT clock_timestamp();
