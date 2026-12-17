import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { Field, Type } from 'protobufjs';
import { createTestApp, databaseUrl, resetAndSeed, type Seed, type TestApp } from '../testing/support';
import { normalizeSeverity } from './otlp.service';

// Requests are encoded with the OpenTelemetry JS project's own generated OTLP codecs, not with
// our vendored .proto files, so these tests also check that our field numbers match upstream.
const upstream = require('@opentelemetry/otlp-proto-exporter-base/build/src/generated/root') as any;
const proto = upstream.opentelemetry.proto;

type Json = Record<string, unknown>;
const encode = (type: { encode(m: unknown): { finish(): Uint8Array }; fromObject(o: Json): unknown }, value: Json) =>
  Buffer.from(type.encode(type.fromObject(value)).finish());

const NOW_NANOS = '1797508800000000000'; // 2026-12-17T12:00:00Z
const kv = (key: string, value: Json) => ({ key, value });
const resource = (extra: Json[] = []) => ({
  attributes: [kv('host.name', { stringValue: 'orders-prod-01' }), kv('service.name', { stringValue: 'iomp-agent' }), ...extra],
});
const TRACE_ID = Buffer.from('5b8efff798038103d269b633813fc60c', 'hex');
const SPAN_ID = Buffer.from('eee19b7ec3c1b174', 'hex');

describe('OTLP intake', { skip: databaseUrl ? false : 'DATABASE_URL is not set' }, () => {
  let t: TestApp;
  let seed: Seed;

  before(async () => {
    t = await createTestApp();
  });
  beforeEach(async () => {
    seed = await resetAndSeed(t.db);
  });
  after(async () => {
    await t?.app.close();
  });

  const post = (signal: string, payload: Buffer, headers: Record<string, string> = {}) =>
    t.app.inject({
      method: 'POST',
      url: `/otlp/v1/${signal}`,
      headers: { 'Content-Type': 'application/x-protobuf', 'X-API-Key': seed.apiKey, ...headers },
      payload,
    });

  const metricsRequest = (metrics: Json[], extraResource: Json[] = []) =>
    encode(proto.collector.metrics.v1.ExportMetricsServiceRequest, {
      resourceMetrics: [{ resource: resource(extraResource), scopeMetrics: [{ scope: { name: 'iomp.agent' }, metrics }] }],
    });

  const gauge = (name: string, value: number, attributes: Json[] = []) => ({
    name,
    unit: '1',
    gauge: { dataPoints: [{ timeUnixNano: NOW_NANOS, asDouble: value, attributes }] },
  });

  test('metrics: every point type is stored, a series is reused across requests', async () => {
    const request = metricsRequest([
      gauge('system.cpu.utilization', 0.42, [kv('cpu', { intValue: 0 })]),
      {
        name: 'system.network.io',
        unit: 'By',
        sum: {
          aggregationTemporality: 2,
          isMonotonic: true,
          dataPoints: [{ startTimeUnixNano: '1797505200000000000', timeUnixNano: NOW_NANOS, asInt: 123456789 }],
        },
      },
      {
        name: 'http.server.duration',
        unit: 'ms',
        histogram: {
          aggregationTemporality: 2,
          dataPoints: [{ timeUnixNano: NOW_NANOS, count: 3, sum: 30, bucketCounts: [1, 2, 0], explicitBounds: [5, 50] }],
        },
      },
      {
        name: 'rpc.latency',
        unit: 's',
        summary: {
          dataPoints: [{ timeUnixNano: NOW_NANOS, count: 2, sum: 1.5, quantileValues: [{ quantile: 0.5, value: 0.7 }] }],
        },
      },
    ]);
    const res = await post('metrics', request);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.headers['content-type'], 'application/x-protobuf');
    const answer = proto.collector.metrics.v1.ExportMetricsServiceResponse.decode(res.rawPayload);
    assert.equal(answer.partialSuccess, null);

    assert.equal((await post('metrics', metricsRequest([gauge('system.cpu.utilization', 0.5, [kv('cpu', { intValue: 0 })])]))).statusCode, 200);

    const { rows: series } = await t.db.pool.query(
      'SELECT name, type, unit, temporality, is_monotonic, resource, attributes, source_id FROM metric_series ORDER BY name',
    );
    assert.deepEqual(
      series.map((s) => [s.name, s.type, s.unit, s.temporality, s.is_monotonic]),
      [
        ['http.server.duration', 'histogram', 'ms', 'cumulative', null],
        ['rpc.latency', 'summary', 's', null, null],
        ['system.cpu.utilization', 'gauge', '1', null, null],
        ['system.network.io', 'sum', 'By', 'cumulative', true],
      ],
    );
    assert.deepEqual(series[2].attributes, { cpu: 0 });
    assert.equal(series[2].resource['host.name'], 'orders-prod-01');
    assert.ok(series.every((s) => s.source_id === seed.sourceId));

    const { rows: points } = await t.db.pool.query(
      `SELECT s.name, p.time, p.start_time, p.value, p.details FROM metric_points p
         JOIN metric_series s ON s.id = p.series_id ORDER BY s.name, p.value`,
    );
    assert.equal(points.length, 5);
    const byName = (name: string) => points.filter((p) => p.name === name);
    assert.deepEqual(byName('system.cpu.utilization').map((p) => p.value), [0.42, 0.5]);
    assert.equal(byName('system.cpu.utilization')[0].time.toISOString(), '2026-12-17T12:00:00.000Z');
    assert.equal(byName('system.network.io')[0].value, 123456789);
    assert.equal(byName('system.network.io')[0].start_time.toISOString(), '2026-12-17T11:00:00.000Z');
    assert.deepEqual(byName('http.server.duration')[0].details, {
      count: 3,
      sum: 30,
      min: null,
      max: null,
      bucket_counts: [1, 2, 0],
      explicit_bounds: [5, 50],
    });
    assert.deepEqual(byName('rpc.latency')[0].details, { count: 2, sum: 1.5, quantile_values: [{ quantile: 0.5, value: 0.7 }] });
  });

  test('metrics: a series over 30 labels is refused as partial success, the rest is stored', async () => {
    const many = Array.from({ length: 29 }, (_, i) => kv(`label_${i}`, { stringValue: 'x' }));
    const res = await post('metrics', metricsRequest([gauge('too.wide', 1, many), gauge('ok', 1)]));
    assert.equal(res.statusCode, 200);
    const answer = proto.collector.metrics.v1.ExportMetricsServiceResponse.decode(res.rawPayload);
    assert.equal(Number(answer.partialSuccess.rejectedDataPoints), 1);
    assert.match(answer.partialSuccess.errorMessage, /30 labels/);
    const { rows } = await t.db.pool.query('SELECT name FROM metric_series');
    assert.deepEqual(rows.map((r) => r.name), ['ok']);
  });

  test('metrics: resource attributes never override the source of the key', async () => {
    const other = randomUUID();
    await post('metrics', metricsRequest([gauge('x', 1)], [kv('iomp.source_id', { stringValue: other })]));
    const { rows } = await t.db.pool.query('SELECT source_id FROM metric_series');
    assert.deepEqual(rows.map((r) => r.source_id), [seed.sourceId]);
  });

  test('logs: severity is normalized, IDs are hex, gzip is accepted', async () => {
    const request = encode(proto.collector.logs.v1.ExportLogsServiceRequest, {
      resourceLogs: [
        {
          resource: resource(),
          scopeLogs: [
            {
              scope: { name: 'journald' },
              logRecords: [
                {
                  timeUnixNano: NOW_NANOS,
                  observedTimeUnixNano: NOW_NANOS,
                  severityNumber: 17,
                  severityText: 'ERROR',
                  body: { stringValue: 'disk is full' },
                  attributes: [kv('unit', { stringValue: 'orders.service' })],
                  traceId: TRACE_ID,
                  spanId: SPAN_ID,
                },
                { observedTimeUnixNano: NOW_NANOS, body: { kvlistValue: { values: [kv('a', { boolValue: true })] } } },
              ],
            },
          ],
        },
      ],
    });
    const res = await post('logs', gzipSync(request), { 'Content-Encoding': 'gzip' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(proto.collector.logs.v1.ExportLogsServiceResponse.decode(res.rawPayload).partialSuccess, null);

    const { rows } = await t.db.pool.query(
      'SELECT time, severity_number, severity_text, severity, body, attributes, trace_id, span_id FROM log_records ORDER BY severity_number DESC',
    );
    assert.equal(rows.length, 2);
    assert.equal(rows[0].severity, 'High');
    assert.equal(rows[0].body, 'disk is full');
    assert.deepEqual(rows[0].attributes, { unit: 'orders.service' });
    assert.equal(rows[0].trace_id, TRACE_ID.toString('hex'));
    assert.equal(rows[0].span_id, SPAN_ID.toString('hex'));
    assert.equal(rows[1].severity, 'Unknown');
    assert.equal(rows[1].time, null);
    assert.deepEqual(rows[1].body, { a: true });
  });

  test('severity mapping follows spec 4.4', () => {
    assert.deepEqual(
      [0, 1, 5, 9, 12, 13, 16, 17, 20, 21, 24, 25].map(normalizeSeverity),
      ['Unknown', 'Info', 'Info', 'Info', 'Info', 'Medium', 'Medium', 'High', 'High', 'Critical', 'Critical', 'Unknown'],
    );
  });

  test('traces: spans are stored, spans with invalid IDs are refused', async () => {
    const span = (extra: Json = {}) => ({
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      name: 'GET /orders',
      kind: 2,
      startTimeUnixNano: NOW_NANOS,
      endTimeUnixNano: '1797508800250000000',
      status: { code: 2, message: 'timeout' },
      attributes: [kv('http.status_code', { intValue: 504 })],
      ...extra,
    });
    const request = encode(proto.collector.trace.v1.ExportTraceServiceRequest, {
      resourceSpans: [
        { resource: resource(), scopeSpans: [{ scope: { name: 'app' }, spans: [span(), span({ spanId: Buffer.alloc(8) })] }] },
      ],
    });
    const res = await post('traces', request);
    assert.equal(res.statusCode, 200, res.body);
    const answer = proto.collector.trace.v1.ExportTraceServiceResponse.decode(res.rawPayload);
    assert.equal(Number(answer.partialSuccess.rejectedSpans), 1);

    const { rows } = await t.db.pool.query('SELECT * FROM spans');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].trace_id, TRACE_ID.toString('hex'));
    assert.equal(rows[0].parent_span_id, null);
    assert.equal(rows[0].kind, 2);
    assert.equal(rows[0].status_code, 2);
    assert.equal(rows[0].status_message, 'timeout');
    assert.equal(rows[0].end_time.toISOString(), '2026-12-17T12:00:00.250Z');
    assert.deepEqual(rows[0].attributes, { 'http.status_code': 504 });
  });

  // google.rpc.Status, decoded independently of our codec: field 1 code, field 2 message.
  const rpcStatus = new Type('Status').add(new Field('code', 1, 'int32')).add(new Field('message', 2, 'string'));
  const status = (res: { rawPayload: Buffer }) =>
    rpcStatus.toObject(rpcStatus.decode(res.rawPayload)) as { code: number; message: string };

  test('errors are protobuf google.rpc.Status with OTLP status codes', async () => {
    const body = metricsRequest([gauge('x', 1)]);

    const noKey = await post('metrics', body, { 'X-API-Key': '' });
    assert.equal(noKey.statusCode, 401);
    assert.equal(noKey.headers['content-type'], 'application/x-protobuf');
    assert.equal(status(noKey).code, 16);

    const json = await post('metrics', Buffer.from('{}'), { 'Content-Type': 'application/json' });
    assert.equal(json.statusCode, 415);
    assert.equal(status(json).code, 3);

    const garbage = await post('metrics', Buffer.from([0xff, 0xff, 0xff, 0xff]));
    assert.equal(garbage.statusCode, 400);
    assert.match(status(garbage).message, /ExportMetricsServiceRequest/);

    const big = await post('logs', Buffer.alloc(5 * 1024 * 1024 + 1));
    assert.equal(big.statusCode, 413);

    await t.db.pool.query(`UPDATE service_accounts SET permissions = '{data.read}'`);
    assert.equal((await post('metrics', body)).statusCode, 403);
    await t.db.pool.query(`UPDATE service_accounts SET permissions = '{events.ingest}'`);

    const second = randomUUID();
    await t.db.pool.query(`INSERT INTO data_sources (id, name, type) VALUES ($1, 'second', 'iomp_agent')`, [second]);
    await t.db.pool.query(
      'INSERT INTO service_account_sources SELECT service_account_id, $1 FROM service_account_sources LIMIT 1',
      [second],
    );
    const twoSources = await post('metrics', body);
    assert.equal(twoSources.statusCode, 403);
    assert.equal(status(twoSources).code, 7);
  });
});
