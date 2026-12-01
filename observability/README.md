# Model performance in Grafana

Import [model-performance.json](model-performance.json) in Grafana under **Dashboards → New → Import** and select a Prometheus data source. The dashboard opens on **Device** measurements. Select **CLI** to inspect model calls made directly by the local CLI. Filter either source by provider, model, and outcome. [Grafana dashboard import](https://grafana.com/docs/grafana/latest/visualizations/dashboards/build-dashboards/import-dashboards/)

Each row compares per-provider and per-model p50, p95, and p99 over time. The adjacent heatmap shows the bucket distribution for the selected models combined. Select one model to inspect its distribution. The bottom panel shows the observation rate for each metric and model.

| Measurement | Observations |
| --- | --- |
| Model request duration | Elapsed model request time in seconds, including the wait for the first output. |
| Time to first output | Seconds from request start to the first observed output. Present for requests that produce output. |
| Output token throughput | Reported output tokens divided by elapsed time between the first and last observed output, in tokens per second. Requires reported usage and a measurable generation interval. |

The dashboard computes percentiles from histogram buckets, so the values are estimates. For a newly observed label set, Prometheus needs a baseline scrape and a later scrape with an increase before the charts show activity. Idle intervals have no percentile. Heatmap counts and observation rates use Grafana's rolling `$__rate_interval` window. [Prometheus histogram functions](https://prometheus.io/docs/prometheus/latest/querying/functions/#histogram_quantile) · [Grafana rate interval](https://grafana.com/docs/grafana/latest/datasources/prometheus/template-variables/#use-__rate_interval)

## Run locally

Use OpenTelemetry Collector Contrib, Prometheus, and Grafana. These configs were tested with Collector Contrib 0.133.0, Prometheus 3.5.0, and Grafana 12.1.1. From the repository root, run each server in its own terminal:

```sh
otelcol-contrib --config observability/collector.yaml
```

```sh
prometheus --config.file=observability/prometheus.yaml --web.listen-address=127.0.0.1:9090
```

Add `http://127.0.0.1:9090` as a Prometheus data source in Grafana, set the data source scrape interval to **15s**, and import the dashboard. The example Collector listens on loopback and offers a metrics pipeline. Configure trace export independently. [Grafana Prometheus data source configuration](https://grafana.com/docs/grafana/latest/datasources/prometheus/configure/)

Configure the following environment on the Device service. Use the same variables in the shell for direct CLI calls.

```sh
export OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http://127.0.0.1:4318/v1/metrics
export OTEL_EXPORTER_OTLP_METRICS_PROTOCOL=http/json
```

For a remote Device or CLI, point the URL at your reachable OTLP/HTTP endpoint. If it requires authorization, set `OTEL_EXPORTER_OTLP_METRICS_HEADERS` in the process environment. [NixOS Device configuration](../nix/README.md#device) · [OTLP/HTTP specification](https://opentelemetry.io/docs/specs/otlp/#otlphttp)

Run metered Device work or send a direct CLI request using a configured model, then check the Collector scrape endpoint for the histogram counts:

```sh
curl -fsS http://127.0.0.1:9464/metrics |
  awk '/^(gen_ai_client_operation_duration|pika_model_time_to_first_output|pika_model_output_tokens_per_second)_count[{]/'
```

Run more requests after the first scrape and verify that Grafana shows observations for the selected provider and model. If the throughput panel is empty, check whether the provider reported usage and produced multiple output events.

## Use an existing Collector

Reuse the processors and Prometheus exporter in [collector.yaml](collector.yaml) with an OTLP/HTTP JSON receiver. The source processor maps the instrumentation scopes `pika-pi.device` and `pika-pi.runtime` to the dashboard label `pika_telemetry_source`. Keep the exporter's `UnderscoreEscapingWithoutSuffixes` strategy so the dashboard finds the expected names. Unique run and request IDs are trace attributes and are absent from the histogram labels. [Prometheus exporter configuration](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.133.0/exporter/prometheusexporter/README.md)

Device histograms are cumulative and carry a Device instance identity. The Collector uses one batch shard and assigns processing timestamps to CLI deltas before accumulating them. This lets it count overlapping turns in processing order, including turns that finish earlier and export later. Send a given CLI metric stream to the same Collector instance. Accumulation is in memory and starts over after a Collector restart or stream expiration. [Collector delta-to-cumulative processor](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/v0.133.0/processor/deltatocumulativeprocessor)

## Verification

```sh
otelcol-contrib validate --config observability/collector.yaml
promtool check config observability/prometheus.yaml
```
