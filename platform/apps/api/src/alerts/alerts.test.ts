import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { generateApiKey } from '../auth/api-keys';
import { createTestApp, databaseUrl, resetAndSeed, type Seed, type TestApp } from '../testing/support';

type Json = Record<string, unknown>;
type Alert = Json & { id: string; version: number; status: string; event_count: number; cycle: number };

describe('alerts', { skip: databaseUrl ? false : 'DATABASE_URL is not set' }, () => {
  let t: TestApp;
  let seed: Seed;
  let n = 0;

  before(async () => {
    t = await createTestApp();
  });
  beforeEach(async () => {
    seed = await resetAndSeed(t.db, { permissions: ['events.ingest', 'data.read', 'incident.ack'] });
  });
  after(async () => {
    await t?.app.close();
  });

  const event = (status: 'Active' | 'Cleared', timestamp: string, extra: Json = {}): Json => ({
    source_event_id: `evt-${++n}`,
    timestamp,
    event_type: 'health_check.failed',
    severity: 'High',
    status,
    source_object_id: 'orders-prod-01',
    condition_id: 'orders-readiness',
    title: 'Service failed the availability check',
    message: 'Three consecutive HTTPS checks timed out',
    labels: { environment: 'production', service: 'orders' },
    ...extra,
  });

  async function ingest(...events: Json[]): Promise<void> {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/v1/events:ingest',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': seed.apiKey,
        'Idempotency-Key': `alert-test-${++n}-${randomUUID()}`,
      },
      payload: JSON.stringify({ schema_version: '1.0', source_id: seed.sourceId, events }),
    });
    assert.equal(res.statusCode, 202, res.body);
  }

  async function list(query = ''): Promise<{ items: Alert[]; next_cursor: string | null }> {
    const res = await t.app.inject({ method: 'GET', url: `/api/v1/alerts${query}`, headers: { 'X-API-Key': seed.apiKey } });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  }

  const ack = (id: string, ifMatch: string | undefined, body: unknown = { reason: 'Looking into it' }, key?: string) =>
    t.app.inject({
      method: 'POST',
      url: `/api/v1/alerts/${id}/acknowledgments`,
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': seed.apiKey,
        'Idempotency-Key': key ?? `ack-test-${++n}-${randomUUID()}`,
        ...(ifMatch === undefined ? {} : { 'If-Match': ifMatch }),
      },
      payload: JSON.stringify(body),
    });

  test('opening opens one alert, repeats raise the count, the newest event sets severity', async () => {
    await ingest(event('Active', '2026-12-17T10:00:00Z'));
    await ingest(event('Active', '2026-12-17T10:01:00Z', { severity: 'Critical', title: 'Still failing' }));
    await ingest(event('Active', '2026-12-17T09:59:00Z', { severity: 'Low' }));

    const { items } = await list();
    assert.equal(items.length, 1);
    const [alert] = items;
    assert.equal(alert!.status, 'Active');
    assert.equal(alert!.cycle, 1);
    assert.equal(alert!.event_count, 3);
    assert.equal(alert!.severity, 'Critical');
    assert.equal(alert!.title, 'Still failing');
    assert.equal(alert!.first_seen_at, '2026-12-17T10:00:00.000Z');
    assert.equal(alert!.last_seen_at, '2026-12-17T10:01:00.000Z');
    assert.equal(alert!.version, 3);
    assert.equal(alert!.acknowledgment, null);
    assert.equal(alert!.recovery_event_id, null);
  });

  test('a newer recovery clears the alert, the next opening starts cycle 2', async () => {
    await ingest(event('Active', '2026-12-17T10:00:00Z'));
    await ingest(event('Cleared', '2026-12-17T10:05:00Z'));
    let { items } = await list();
    assert.equal(items[0]!.status, 'Cleared');
    assert.equal(items[0]!.cleared_at, '2026-12-17T10:05:00.000Z');
    assert.equal(typeof items[0]!.recovery_event_id, 'string');
    assert.equal(items[0]!.event_count, 1);

    await ingest(event('Active', '2026-12-17T10:10:00Z'));
    ({ items } = await list('?sort=first_seen_at'));
    assert.deepEqual(
      items.map((a) => [a.cycle, a.status]),
      [
        [1, 'Cleared'],
        [2, 'Active'],
      ],
    );
    assert.equal(items[0]!.fingerprint, items[1]!.fingerprint);
  });

  test('an old recovery does not close a newer firing (TEST-025)', async () => {
    await ingest(event('Active', '2026-12-17T10:00:00Z'));
    await ingest(event('Active', '2026-12-17T10:10:00Z'));
    await ingest(event('Cleared', '2026-12-17T10:05:00Z'));
    await ingest(event('Cleared', '2026-12-17T10:10:00Z'));
    const { items } = await list();
    assert.equal(items.length, 1);
    assert.equal(items[0]!.status, 'Active');
    assert.equal(items[0]!.event_count, 2);
  });

  test('a late opening older than the last recovery does not reopen', async () => {
    await ingest(event('Active', '2026-12-17T10:00:00Z'));
    await ingest(event('Cleared', '2026-12-17T10:05:00Z'));
    await ingest(event('Active', '2026-12-17T10:03:00Z'));
    const { items } = await list();
    assert.equal(items.length, 1);
    assert.equal(items[0]!.status, 'Cleared');
  });

  test('source_sequence orders events of one source when both have it', async () => {
    await ingest(event('Active', '2026-12-17T10:00:00Z', { source_sequence: 10 }));
    // Earlier timestamp, but a higher sequence: newer.
    await ingest(event('Cleared', '2026-12-17T09:59:00Z', { source_sequence: 11 }));
    const { items } = await list();
    assert.equal(items[0]!.status, 'Cleared');
  });

  test('a recovery and an opening in one batch apply in order', async () => {
    await ingest(event('Active', '2026-12-17T10:00:00Z'), event('Cleared', '2026-12-17T10:01:00Z'));
    const { items } = await list();
    assert.equal(items.length, 1);
    assert.equal(items[0]!.status, 'Cleared');
  });

  test('heartbeat, inventory and duplicates never touch alerts', async () => {
    const opening = event('Active', '2026-12-17T10:00:00Z');
    await ingest(opening);
    await ingest(opening);
    await ingest({
      source_event_id: `hb-${++n}`,
      timestamp: '2026-12-17T10:00:30Z',
      event_type: 'agent.heartbeat',
      severity: 'Info',
      status: 'Unknown',
      title: 'Agent heartbeat',
      message: 'alive',
      labels: {},
    });
    const { items } = await list();
    assert.equal(items.length, 1);
    assert.equal(items[0]!.event_count, 1);
  });

  test('different conditions are different alerts; links the CI by source_object_id', async () => {
    const ciId = randomUUID();
    await t.db.pool.query(
      `INSERT INTO cis (id, type, name, lifecycle_status, version, data_source_id, source_object_id, created_at, updated_at)
       VALUES ($1, 'host', 'orders-prod-01', 'Proposed', 1, $2, 'orders-prod-01', now(), now())`,
      [ciId, seed.sourceId],
    );
    await ingest(event('Active', '2026-12-17T10:00:00Z'));
    await ingest(event('Active', '2026-12-17T10:00:00Z', { condition_id: 'orders-liveness', severity: 'Medium' }));
    const { items } = await list();
    assert.equal(items.length, 2);
    assert.deepEqual(
      items.map((a) => a.severity),
      ['High', 'Medium'],
    );
    assert.ok(items.every((a) => a.ci_id === ciId));
    assert.equal((await list(`?ci_id=${ciId}&severity=Medium`)).items.length, 1);
  });

  test('filters, sorting and cursor pages', async () => {
    const severities = ['Low', 'Critical', 'Medium', 'High', 'Critical'];
    for (const [i, severity] of severities.entries()) {
      await ingest(event('Active', `2026-12-17T10:0${i}:00Z`, { condition_id: `c-${i}`, severity }));
    }
    await ingest(event('Cleared', '2026-12-17T10:09:00Z', { condition_id: 'c-0', severity: 'Low' }));

    const all = await list();
    assert.deepEqual(
      all.items.map((a) => [a.severity, a.condition_id]),
      [
        ['Critical', 'c-4'],
        ['Critical', 'c-1'],
        ['High', 'c-3'],
        ['Medium', 'c-2'],
        ['Low', 'c-0'],
      ],
    );

    const first = await list('?limit=2');
    assert.equal(first.items.length, 2);
    assert.ok(first.next_cursor);
    const second = await list(`?limit=2&cursor=${first.next_cursor}`);
    const third = await list(`?limit=2&cursor=${second.next_cursor}`);
    assert.equal(third.next_cursor, null);
    assert.deepEqual(
      [...first.items, ...second.items, ...third.items].map((a) => a.id),
      all.items.map((a) => a.id),
    );

    assert.equal((await list('?status=Cleared')).items.length, 1);
    assert.equal((await list('?severity=Critical,High')).items.length, 3);
    assert.equal((await list('?suppressed=false')).items.length, 5);
    assert.equal((await list('?suppressed=true')).items.length, 0);
    assert.equal((await list('?q=availability')).items.length, 5);

    const bad = await t.app.inject({
      method: 'GET',
      url: `/api/v1/alerts?limit=2&status=Active&cursor=${first.next_cursor}`,
      headers: { 'X-API-Key': seed.apiKey },
    });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().code, 'INVALID_CURSOR');
    for (const query of ['?sort=title', '?severity=Huge', '?suppressed=yes', '?status=Open']) {
      const res = await t.app.inject({ method: 'GET', url: `/api/v1/alerts${query}`, headers: { 'X-API-Key': seed.apiKey } });
      assert.equal(res.statusCode, 422, query);
    }
  });

  test('another source does not see the alerts', async () => {
    await ingest(event('Active', '2026-12-17T10:00:00Z'));
    const other = await resetAndSeedOther();
    const res = await t.app.inject({ method: 'GET', url: '/api/v1/alerts', headers: { 'X-API-Key': other } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().items.length, 0);
  });

  async function resetAndSeedOther(): Promise<string> {
    const sourceId = randomUUID();
    const accountId = randomUUID();
    await t.db.pool.query(`INSERT INTO data_sources (id, name, type) VALUES ($1, 'other', 'iomp_agent')`, [sourceId]);
    await t.db.pool.query(`INSERT INTO service_accounts (id, name, permissions) VALUES ($1, 'other', '{data.read}')`, [
      accountId,
    ]);
    await t.db.pool.query('INSERT INTO service_account_sources VALUES ($1, $2)', [accountId, sourceId]);
    const { key, prefix, secretSha256 } = generateApiKey();
    await t.db.pool.query(
      `INSERT INTO api_keys (id, service_account_id, prefix, secret_sha256, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '90 days')`,
      [randomUUID(), accountId, prefix, secretSha256],
    );
    return key;
  }

  test('acknowledgment: If-Match, conflicts and idempotent retry', async () => {
    await ingest(event('Active', '2026-12-17T10:00:00Z'));
    const [alert] = (await list()).items;
    const id = alert!.id;

    assert.equal((await ack(id, undefined)).statusCode, 428);
    assert.equal((await ack(id, '"99"')).statusCode, 412);
    assert.equal((await ack(id, `"${alert!.version}"`, { reason: '' })).statusCode, 422);
    assert.equal((await ack(randomUUID(), '"1"')).statusCode, 404);

    const key = `ack-fixed-key-${randomUUID()}`;
    const done = await ack(id, `"${alert!.version}"`, { reason: 'Looking into it' }, key);
    assert.equal(done.statusCode, 200, done.body);
    assert.equal(done.headers.etag, `"${alert!.version + 1}"`);
    const body = done.json() as Alert & { acknowledgment: Json };
    assert.equal(body.acknowledgment.reason, 'Looking into it');
    assert.match(String(body.acknowledgment.actor), /^service_account:/);

    const retry = await ack(id, `"${alert!.version}"`, { reason: 'Looking into it' }, key);
    assert.equal(retry.statusCode, 200);
    assert.deepEqual(retry.json(), done.json());
    const reused = await ack(id, `"${alert!.version}"`, { reason: 'Other' }, key);
    assert.equal(reused.statusCode, 409);
    assert.equal(reused.json().code, 'IDEMPOTENCY_CONFLICT');

    const again = await ack(id, `"${body.version}"`);
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().code, 'ALERT_ALREADY_ACKNOWLEDGED');

    // Acknowledgment survives repeats, and a cleared alert cannot be acknowledged.
    await ingest(event('Active', '2026-12-17T10:01:00Z'));
    assert.equal((await list('?acknowledged=true')).items.length, 1);
    await ingest(event('Cleared', '2026-12-17T10:02:00Z'));
    await ingest(event('Active', '2026-12-17T10:03:00Z'));
    const cleared = (await list('?status=Cleared')).items[0]!;
    assert.equal(cleared.event_count, 2);
    const late = await ack(cleared.id, `"${cleared.version}"`);
    assert.equal(late.statusCode, 409);
    assert.equal(late.json().code, 'ALERT_NOT_ACTIVE');
    assert.equal((await list('?acknowledged=false')).items.length, 1);
  });

  test('acknowledgment needs incident.ack', async () => {
    await ingest(event('Active', '2026-12-17T10:00:00Z'));
    const [alert] = (await list()).items;
    await t.db.pool.query(`UPDATE service_accounts SET permissions = '{events.ingest,data.read}'`);
    const res = await ack(alert!.id, `"${alert!.version}"`);
    assert.equal(res.statusCode, 403);
  });
});
