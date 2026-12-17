# ADR-PL-003: OTLP intake and telemetry storage

- Status: Accepted
- Deciders: @mutednew (platform)
- Date: 2026-12-17
- Issue: #40

## Context

`contracts/otlp-profile.yaml` (GAP-AG-004) fixes how the agent sends metrics, logs and traces: OTLP/HTTP Protobuf at `/otlp/v1/{metrics,logs,traces}`, the same `X-API-Key`, the source taken from the key, 5 MiB decoded, gzip with a 20:1 ratio, partial success as a terminal answer, 429/502/503/504 retryable. The platform spec names a time-series database, a log/event store and trace storage as targets (sections 6 and 7.1), and ADR-PL-001 deferred them ("VictoriaMetrics, ClickHouse, OpenTelemetry Collector, each with its own ADR when the first task needs it").

The first task is to accept the agent's OTLP traffic and keep it queryable for the diploma demo. Volumes there are a few hosts, not CAP-MVP (spec 6.1).

## Decision

| Concern | Choice |
| --- | --- |
| Intake | The NestJS API serves `/otlp/v1/*` itself. No OpenTelemetry Collector in front for now: auth, source binding and limits must be ours anyway, and a Collector would be one more service to run |
| Decoding | `protobufjs` with the OTLP messages from opentelemetry-proto v1.3.2 (the profile's `otlp_spec_version`), vendored as `.proto` files under `apps/api/proto/` (Apache-2.0). Only the fields the platform stores are declared; protobuf skips the rest. JSON encoding is 415, as the profile says |
| Permission | `events.ingest`, the same as `events:ingest`: the profile says OTLP uses the same credential. A key bound to more than one source gets 403 |
| Errors | 4xx/5xx bodies are protobuf `google.rpc.Status` (OTLP/HTTP spec), not problem+json. 401, 403, 400 (undecodable body), 413, 415; 503 when PostgreSQL is unavailable |
| Partial success | A request is stored in one transaction. Items the platform refuses are counted in `partial_success` with one `error_message`, and the rest is stored. Refused: a metric data point whose series has more than 30 labels (resource + point attributes, profile `max_labels_per_series`), a metric or span without a name, a span with an invalid trace or span ID |
| Metrics storage | PostgreSQL: `metric_series` (one row per source + metric name + type + unit + label set, identified by a SHA-256 of them) and `metric_points` (time, start time, value; histograms and summaries keep their buckets/quantiles as JSON). Raw points only; 5-minute aggregates come with retention |
| Logs storage | PostgreSQL `log_records`: time, observed time, OTLP severity number and text, normalized severity per spec 4.4 (FATAL range Critical, ERROR High, WARN Medium, INFO/DEBUG/TRACE Info, unspecified Unknown), body, attributes, resource, trace and span IDs |
| Traces storage | PostgreSQL `spans`: trace and span IDs as hex, parent, name, kind, start/end, status, attributes, resource |
| Duplicates | Not removed. OTLP has no idempotency key; the profile says a retry after an uncertain failure may duplicate, and exactly-once is not promised |

## Consequences

- The agent can export to the platform with nothing but Node and PostgreSQL running.
- PostgreSQL is not a time-series database. At demo volumes this is fine; under real load the tables become the first thing to move. The move is a storage change behind the same intake (VictoriaMetrics for points, ClickHouse for logs and spans), each with its own ADR, and does not change the profile.
- Not done here, each a follow-up: retention purge (metrics 30 d raw, logs 14 d, traces 7 d, spec 7.1), per-signal quotas with 429, query APIs (they need a contract PR first), OTLP/gRPC (not in profile v0).
