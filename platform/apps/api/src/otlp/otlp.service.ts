import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { CLOCK, type Clock } from '../common/clock';
import { Database } from '../db/database';
import {
  type AnyValue,
  anyValueToJson,
  attributesToJson,
  decodeRequest,
  encodeResponse,
  idToHex,
  type KeyValue,
  nanosToDate,
  type Resource,
  type Scope,
  type Signal,
} from './codec';

// OTLP/HTTP intake (contracts/otlp-profile.yaml, ADR-PL-003). Each request is stored in one
// transaction; refused items are reported in partial_success and the rest is kept.

const MAX_LABELS_PER_SERIES = 30;

interface NumberPoint {
  attributes: KeyValue[];
  start_time_unix_nano: string;
  time_unix_nano: string;
  value?: 'as_double' | 'as_int';
  as_double?: number;
  as_int?: string;
  flags: number;
}
interface HistogramPoint {
  attributes: KeyValue[];
  start_time_unix_nano: string;
  time_unix_nano: string;
  count: string;
  sum?: number;
  bucket_counts: string[];
  explicit_bounds: number[];
  flags: number;
  min?: number;
  max?: number;
}
interface ExponentialPoint {
  attributes: KeyValue[];
  start_time_unix_nano: string;
  time_unix_nano: string;
  count: string;
  sum?: number;
  scale: number;
  zero_count: string;
  zero_threshold: number;
  positive: { offset: number; bucket_counts: string[] } | null;
  negative: { offset: number; bucket_counts: string[] } | null;
  flags: number;
  min?: number;
  max?: number;
}
interface SummaryPoint {
  attributes: KeyValue[];
  start_time_unix_nano: string;
  time_unix_nano: string;
  count: string;
  sum: number;
  quantile_values: { quantile: number; value: number }[];
  flags: number;
}
interface Metric {
  name: string;
  description: string;
  unit: string;
  data?: 'gauge' | 'sum' | 'histogram' | 'exponential_histogram' | 'summary';
  gauge?: { data_points: NumberPoint[] };
  sum?: { data_points: NumberPoint[]; aggregation_temporality: number; is_monotonic: boolean };
  histogram?: { data_points: HistogramPoint[]; aggregation_temporality: number };
  exponential_histogram?: { data_points: ExponentialPoint[]; aggregation_temporality: number };
  summary?: { data_points: SummaryPoint[] };
}
interface MetricsRequest {
  resource_metrics: { resource: Resource | null; scope_metrics: { scope: Scope | null; metrics: Metric[] }[] }[];
}
interface LogRecord {
  time_unix_nano: string;
  observed_time_unix_nano: string;
  severity_number: number;
  severity_text: string;
  body: AnyValue | null;
  attributes: KeyValue[];
  flags: number;
  trace_id: Buffer;
  span_id: Buffer;
}
interface LogsRequest {
  resource_logs: { resource: Resource | null; scope_logs: { scope: Scope | null; log_records: LogRecord[] }[] }[];
}
interface Span {
  trace_id: Buffer;
  span_id: Buffer;
  trace_state: string;
  parent_span_id: Buffer;
  flags: number;
  name: string;
  kind: number;
  start_time_unix_nano: string;
  end_time_unix_nano: string;
  attributes: KeyValue[];
  status: { message: string; code: number } | null;
}
interface TracesRequest {
  resource_spans: { resource: Resource | null; scope_spans: { scope: Scope | null; spans: Span[] }[] }[];
}

const TEMPORALITY: Record<number, string | null> = { 0: null, 1: 'delta', 2: 'cumulative' };

// OTLP severity number to normalized severity (platform spec 4.4, ASSUMPTION-011).
export function normalizeSeverity(severityNumber: number): string {
  if (severityNumber >= 21 && severityNumber <= 24) return 'Critical';
  if (severityNumber >= 17) return severityNumber <= 20 ? 'High' : 'Unknown';
  if (severityNumber >= 13) return 'Medium';
  if (severityNumber >= 1) return 'Info';
  return 'Unknown';
}

class Rejections {
  count = 0;
  private readonly reasons = new Set<string>();
  add(reason: string, n = 1): void {
    this.count += n;
    this.reasons.add(reason);
  }
  message(): string {
    return [...this.reasons].join('; ');
  }
}

export interface OtlpResult {
  body: Buffer;
}

@Injectable()
export class OtlpService {
  constructor(
    private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async export(signal: Signal, sourceId: string, body: Buffer): Promise<OtlpResult> {
    const now = this.clock.now();
    const rejections = new Rejections();
    await this.db.transaction(async (tx) => {
      if (signal === 'metrics') await this.metrics(tx, sourceId, decodeRequest<MetricsRequest>(signal, body), now, rejections);
      if (signal === 'logs') await this.logs(tx, sourceId, decodeRequest<LogsRequest>(signal, body), now);
      if (signal === 'traces') await this.traces(tx, sourceId, decodeRequest<TracesRequest>(signal, body), now, rejections);
    });
    return { body: encodeResponse(signal, rejections.count, rejections.message()) };
  }

  private async metrics(tx: PoolClient, sourceId: string, request: MetricsRequest, now: Date, rejections: Rejections) {
    const series = new Map<string, Record<string, unknown>>();
    const points: Record<string, unknown>[] = [];

    for (const rm of request.resource_metrics) {
      const resource = attributesToJson(rm.resource?.attributes ?? []);
      for (const sm of rm.scope_metrics) {
        for (const metric of sm.metrics) {
          const kind = metric.data;
          const data = kind ? metric[kind] : undefined;
          const dataPoints: (NumberPoint | HistogramPoint | ExponentialPoint | SummaryPoint)[] = data?.data_points ?? [];
          if (!metric.name || !kind) {
            rejections.add('metric without a name or data', Math.max(1, dataPoints.length));
            continue;
          }
          const temporality =
            data && 'aggregation_temporality' in data ? (TEMPORALITY[data.aggregation_temporality] ?? null) : null;
          const monotonic = kind === 'sum' ? (metric.sum?.is_monotonic ?? false) : null;

          for (const point of dataPoints) {
            const attributes = attributesToJson(point.attributes);
            const labels = new Set([...Object.keys(resource), ...Object.keys(attributes)]);
            if (labels.size > MAX_LABELS_PER_SERIES) {
              rejections.add(`series over ${MAX_LABELS_PER_SERIES} labels`);
              continue;
            }
            const time = nanosToDate(point.time_unix_nano);
            if (!time) {
              rejections.add('data point without time_unix_nano');
              continue;
            }
            const key = createHash('sha256')
              .update(JSON.stringify([sourceId, metric.name, kind, metric.unit, sortKeys(resource), sortKeys(attributes)]))
              .digest('hex');
            if (!series.has(key)) {
              series.set(key, {
                id: randomUUID(),
                source_id: sourceId,
                series_key: key,
                name: metric.name,
                type: kind,
                unit: metric.unit,
                temporality,
                is_monotonic: monotonic,
                description: metric.description,
                resource,
                attributes,
                scope_name: sm.scope?.name ?? '',
                created_at: now,
                last_seen_at: now,
              });
            }
            points.push({
              series_key: key,
              time,
              time_unix_nano: point.time_unix_nano,
              start_time: nanosToDate(point.start_time_unix_nano),
              ...pointValue(kind, point),
              flags: point.flags,
              received_at: now,
            });
          }
        }
      }
    }
    if (points.length === 0) return;

    const { rows } = await tx.query<{ id: string; series_key: string }>(
      `INSERT INTO metric_series
         SELECT * FROM jsonb_populate_recordset(NULL::metric_series, $1)
       ON CONFLICT (series_key) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at
       RETURNING id, series_key`,
      [JSON.stringify([...series.values()])],
    );
    const ids = new Map(rows.map((row) => [row.series_key, row.id]));
    await tx.query(
      `INSERT INTO metric_points
         SELECT * FROM jsonb_populate_recordset(NULL::metric_points, $1)`,
      [JSON.stringify(points.map(({ series_key, ...rest }) => ({ series_id: ids.get(series_key as string), ...rest })))],
    );
  }

  private async logs(tx: PoolClient, sourceId: string, request: LogsRequest, now: Date) {
    const records: Record<string, unknown>[] = [];
    for (const rl of request.resource_logs) {
      const resource = attributesToJson(rl.resource?.attributes ?? []);
      for (const sl of rl.scope_logs) {
        for (const log of sl.log_records) {
          records.push({
            id: randomUUID(),
            source_id: sourceId,
            time: nanosToDate(log.time_unix_nano),
            observed_time: nanosToDate(log.observed_time_unix_nano),
            severity_number: log.severity_number,
            severity_text: log.severity_text,
            severity: normalizeSeverity(log.severity_number),
            body: anyValueToJson(log.body),
            attributes: attributesToJson(log.attributes),
            resource,
            scope_name: sl.scope?.name ?? '',
            trace_id: idToHex(log.trace_id, 16),
            span_id: idToHex(log.span_id, 8),
            flags: log.flags,
            received_at: now,
          });
        }
      }
    }
    if (records.length === 0) return;
    await tx.query(
      `INSERT INTO log_records SELECT * FROM jsonb_populate_recordset(NULL::log_records, $1)`,
      [JSON.stringify(records)],
    );
  }

  private async traces(tx: PoolClient, sourceId: string, request: TracesRequest, now: Date, rejections: Rejections) {
    const spans: Record<string, unknown>[] = [];
    for (const rs of request.resource_spans) {
      const resource = attributesToJson(rs.resource?.attributes ?? []);
      for (const ss of rs.scope_spans) {
        for (const span of ss.spans) {
          const traceId = idToHex(span.trace_id, 16);
          const spanId = idToHex(span.span_id, 8);
          const start = nanosToDate(span.start_time_unix_nano);
          const end = nanosToDate(span.end_time_unix_nano);
          if (!traceId || !spanId) {
            rejections.add('span with an invalid trace_id or span_id');
            continue;
          }
          if (!span.name || !start || !end) {
            rejections.add('span without a name, start or end time');
            continue;
          }
          spans.push({
            id: randomUUID(),
            source_id: sourceId,
            trace_id: traceId,
            span_id: spanId,
            parent_span_id: idToHex(span.parent_span_id, 8),
            trace_state: span.trace_state,
            name: span.name,
            kind: span.kind,
            start_time: start,
            end_time: end,
            status_code: span.status?.code ?? 0,
            status_message: span.status?.message ?? '',
            attributes: attributesToJson(span.attributes),
            resource,
            scope_name: ss.scope?.name ?? '',
            flags: span.flags,
            received_at: now,
          });
        }
      }
    }
    if (spans.length === 0) return;
    await tx.query(`INSERT INTO spans SELECT * FROM jsonb_populate_recordset(NULL::spans, $1)`, [JSON.stringify(spans)]);
  }
}

function sortKeys(value: Record<string, unknown>): [string, unknown][] {
  return Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function pointValue(
  kind: NonNullable<Metric['data']>,
  point: NumberPoint | HistogramPoint | ExponentialPoint | SummaryPoint,
): { value: number | null; details: Record<string, unknown> | null } {
  if (kind === 'gauge' || kind === 'sum') {
    const p = point as NumberPoint;
    return { value: p.value === 'as_int' ? Number(p.as_int) : (p.as_double ?? 0), details: null };
  }
  if (kind === 'histogram') {
    const p = point as HistogramPoint;
    return {
      value: null,
      details: {
        count: Number(p.count),
        sum: p.sum ?? null,
        min: p.min ?? null,
        max: p.max ?? null,
        bucket_counts: p.bucket_counts.map(Number),
        explicit_bounds: p.explicit_bounds,
      },
    };
  }
  if (kind === 'exponential_histogram') {
    const p = point as ExponentialPoint;
    const buckets = (b: ExponentialPoint['positive']) => (b ? { offset: b.offset, bucket_counts: b.bucket_counts.map(Number) } : null);
    return {
      value: null,
      details: {
        count: Number(p.count),
        sum: p.sum ?? null,
        min: p.min ?? null,
        max: p.max ?? null,
        scale: p.scale,
        zero_count: Number(p.zero_count),
        zero_threshold: p.zero_threshold,
        positive: buckets(p.positive),
        negative: buckets(p.negative),
      },
    };
  }
  const p = point as SummaryPoint;
  return { value: null, details: { count: Number(p.count), sum: p.sum, quantile_values: p.quantile_values } };
}
