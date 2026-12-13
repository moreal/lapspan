WITH project_total AS (
    SELECT COALESCE(sum(cost_nano_usd), 0) AS spent,
           COALESCE(sum(reserved_nano_usd) FILTER (WHERE cost_nano_usd IS NULL), 0) AS reserved
    FROM pika_model_requests WHERE project = $1
), usage_total AS (
    SELECT COALESCE(sum(cost_nano_usd), 0) AS spent,
           count(*) FILTER (WHERE reported AND usage IS NULL) AS unknown,
           count(*) FILTER (WHERE usage IS NOT NULL) AS known,
           COALESCE(sum((usage->>'input')::bigint), 0) AS input,
           COALESCE(sum((usage->>'output')::bigint), 0) AS output,
           COALESCE(sum((usage->>'cacheRead')::bigint), 0) AS cache_read,
           COALESCE(sum((usage->>'cacheWrite')::bigint), 0) AS cache_write
    FROM pika_model_requests WHERE project = $1 AND ($2::text IS NULL OR run = $2)
), run_calls AS (
    SELECT id, provider, model, usage, cost_nano_usd, reserved_at,
           CASE WHEN trace_observation->>'outcome' IN ('succeeded','failed','cancelled')
                THEN trace_observation->>'outcome' END AS outcome,
           CASE WHEN lease_owner->>'kind' = 'project_executor' THEN lease_owner->>'session_id' END AS session_id,
           CASE WHEN jsonb_typeof(trace_observation->'startedAtMs') = 'number'
                THEN (trace_observation->>'startedAtMs')::numeric END AS observed_start,
           CASE WHEN jsonb_typeof(trace_observation->'durationMs') = 'number'
                THEN (trace_observation->>'durationMs')::numeric END AS observed_duration
    FROM pika_model_requests WHERE project = $1 AND run = $2
), timed_calls AS (
    SELECT *, CASE WHEN observed_start >= 1 AND observed_duration BETWEEN 0 AND 3600000
                       AND observed_start + observed_duration < 10000000000000
                   THEN observed_start END AS start_ms
    FROM run_calls
), recent_calls AS (
    SELECT *, COALESCE(start_ms, EXTRACT(EPOCH FROM reserved_at) * 1000) AS sort_ms
    FROM timed_calls
    ORDER BY sort_ms DESC NULLS LAST, id DESC
    LIMIT 129
), listed_calls AS (
    SELECT id, sort_ms, jsonb_strip_nulls(jsonb_build_object(
        'requestId', id,
        'model', model,
        'provider', provider,
        'sessionId', session_id,
        'startedAtMs', start_ms,
        'finishedAtMs', start_ms + observed_duration,
        'state', outcome,
        'inputTokens', usage->'input',
        'outputTokens', usage->'output',
        'cacheReadTokens', usage->'cacheRead',
        'cacheWriteTokens', usage->'cacheWrite',
        'costNanoUsd', cost_nano_usd::text
    )) AS model_call
    FROM recent_calls
    ORDER BY sort_ms DESC NULLS LAST, id DESC
    LIMIT 128
), call_list AS (
    SELECT jsonb_agg(model_call ORDER BY sort_ms DESC NULLS LAST, id DESC) AS calls
    FROM listed_calls
)
SELECT jsonb_build_object(
    'project', id,
    'run', $2::text,
    'budget', jsonb_build_object(
        'limitNanoUsd', budget_nano_usd::text,
        'estimatedSpentNanoUsd', project_total.spent::text,
        'reservedNanoUsd', reserved::text,
        'availableNanoUsd', (budget_nano_usd - project_total.spent - reserved)::text
    ),
    'usage', jsonb_build_object(
        'estimatedCostNanoUsd', usage_total.spent::text,
        'unknownRequests', unknown,
        'reportedRequests', known,
        'tokens', jsonb_build_object(
            'input', input::text, 'output', output::text,
            'cacheRead', cache_read::text, 'cacheWrite', cache_write::text
        )
    )
) || CASE WHEN calls IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('modelCalls', calls) END
  || CASE WHEN (SELECT count(*) FROM recent_calls) > 128
          THEN jsonb_build_object('modelCallsTruncated', true) ELSE '{}'::jsonb END
FROM pika_projects CROSS JOIN project_total CROSS JOIN usage_total CROSS JOIN call_list WHERE id = $1
