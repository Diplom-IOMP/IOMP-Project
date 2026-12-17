import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createTestApp, databaseUrl, resetAndSeed, type Seed, type TestApp } from '../testing/support';

const URL = '/api/v1/topology/relationships';
type Json = Record<string, unknown>;

describe('topology relationships', { skip: databaseUrl ? false : 'DATABASE_URL is not set' }, () => {
  let t: TestApp;
  let seed: Seed;
  let app: string;
  let db: string;
  let n = 0;

  before(async () => {
    t = await createTestApp();
  });
  beforeEach(async () => {
    seed = await resetAndSeed(t.db, { permissions: ['ci.write', 'topology.write'] });
    app = await ci('orders-app');
    db = await ci('orders-db');
  });
  after(async () => {
    await t?.app.close();
  });

  async function ci(objectId: string, sourceId = seed.sourceId): Promise<string> {
    const id = randomUUID();
    await t.db.pool.query(
      `INSERT INTO cis (id, type, name, lifecycle_status, version, data_source_id, source_object_id, created_at, updated_at)
       VALUES ($1, 'host', $2, 'Proposed', 1, $3, $2, now(), now())`,
      [id, objectId, sourceId],
    );
    return id;
  }
  const edge = (extra: Json = {}): Json => ({
    from_ci_id: app,
    to_ci_id: db,
    type: 'depends_on',
    direction: 'directed',
    confidence: 0.8,
    evidence: { kind: 'process_connection', ref: 'tcp:5432', observed_at: '2026-12-17T10:00:00Z' },
    ...extra,
  });
  const create = (body: Json, headers: Record<string, string> = {}) =>
    t.app.inject({
      method: 'POST',
      url: URL,
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': seed.apiKey,
        'Idempotency-Key': `rel-test-key-${++n}-${randomUUID()}`,
        ...headers,
      },
      payload: JSON.stringify(body),
    });
  const patch = (id: string, body: unknown, headers: Record<string, string> = {}) =>
    t.app.inject({
      method: 'PATCH',
      url: `${URL}/${id}`,
      headers: { 'Content-Type': 'application/merge-patch+json', 'X-API-Key': seed.apiKey, ...headers },
      payload: JSON.stringify(body),
    });
  const code = (res: { json: () => unknown }) => (res.json() as { code: string }).code;

  test('create returns 201 with a Proposed edge, Location and ETag', async () => {
    const res = await create(edge());
    assert.equal(res.statusCode, 201, res.body);
    const rel = res.json() as Json;
    assert.equal(rel.status, 'Proposed');
    assert.equal(rel.version, 1);
    assert.equal(rel.source_id, seed.sourceId);
    assert.equal(rel.propagates_failure, true);
    assert.equal(rel.evidence_ref, 'tcp:5432');
    assert.equal(rel.observed_at, '2026-12-17T10:00:00.000Z');
    assert.equal(res.headers.location, `${URL}/${String(rel.id)}`);
    assert.equal(res.headers.etag, '"1"');
  });

  test('a status in the request is not accepted', async () => {
    assert.equal((await create(edge({ status: 'Confirmed' }))).statusCode, 422);
  });

  test('the same key and body return the first response', async () => {
    const headers = { 'Idempotency-Key': 'rel-replay-key-00000001' };
    const first = await create(edge(), headers);
    const second = await create(edge(), headers);
    assert.equal(second.statusCode, 201);
    assert.deepEqual(second.json(), first.json());
  });

  test('an active edge with the same key is 409 RELATIONSHIP_EXISTS with existing_id', async () => {
    const first = (await create(edge())).json() as Json;
    const res = await create(edge({ confidence: 0.5 }));
    assert.equal(res.statusCode, 409);
    assert.equal(code(res), 'RELATIONSHIP_EXISTS');
    assert.equal((res.json() as Json).existing_id, first.id);
  });

  test('an undirected connects_to edge is one edge in both directions', async () => {
    const first = await create(edge({ type: 'connects_to', direction: 'undirected' }));
    assert.equal(first.statusCode, 201);
    assert.equal((first.json() as Json).propagates_failure, false);
    const reverse = await create(edge({ type: 'connects_to', direction: 'undirected', from_ci_id: db, to_ci_id: app }));
    assert.equal(code(reverse), 'RELATIONSHIP_EXISTS');
    assert.equal((await create(edge({ direction: 'undirected' }))).statusCode, 422, 'only connects_to is undirected');
  });

  test('a rejected edge is recreated only with new evidence', async () => {
    const first = (await create(edge())).json() as Json;
    await t.db.pool.query(`UPDATE relationships SET status = 'Rejected' WHERE id = $1`, [first.id]);
    const same = await create(edge());
    assert.equal(code(same), 'RELATIONSHIP_EXISTS');
    assert.equal((same.json() as Json).existing_id, first.id);
    const fresh = await create(edge({ evidence: { kind: 'trace', ref: 'trace:abc' } }));
    assert.equal(fresh.statusCode, 201);
    assert.notEqual((fresh.json() as Json).id, first.id);
  });

  test('self-edges, unknown CIs and CIs of other sources are rejected', async () => {
    assert.equal((await create(edge({ to_ci_id: app }))).statusCode, 422);
    const unknown = await create(edge({ to_ci_id: randomUUID() }));
    assert.equal(unknown.statusCode, 422);
    assert.equal(((unknown.json() as Json).errors as Json[])[0]!.code, 'CI_NOT_FOUND');

    const other = randomUUID();
    await t.db.pool.query(`INSERT INTO data_sources (id, name, type) VALUES ($1, 'other', 'iomp_agent')`, [other]);
    const a = await ci('foreign-a', other);
    const b = await ci('foreign-b', other);
    assert.equal(code(await create(edge({ from_ci_id: a, to_ci_id: b }))), 'SOURCE_MISMATCH');
    assert.equal((await create(edge({ from_ci_id: app, to_ci_id: a }))).statusCode, 201, 'one own CI is enough');
  });

  test('POST needs topology.write', async () => {
    seed = await resetAndSeed(t.db, { permissions: ['ci.write'] });
    app = await ci('a');
    db = await ci('b');
    assert.equal(code(await create(edge())), 'PERMISSION_DENIED');
  });

  test('PATCH refreshes confidence and evidence and keeps a person decision', async () => {
    const rel = (await create(edge())).json() as Json;
    const id = String(rel.id);
    await t.db.pool.query(`UPDATE relationships SET status = 'Confirmed' WHERE id = $1`, [id]);
    const res = await patch(
      id,
      { confidence: 0.95, evidence: { kind: 'process_connection', ref: 'tcp:5433', observed_at: '2026-12-17T11:00:00Z' } },
      { 'If-Match': '"1"' },
    );
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.headers.etag, '"2"');
    const updated = res.json() as Json;
    assert.equal(updated.status, 'Confirmed');
    assert.equal(updated.confidence, 0.95);
    assert.equal(updated.evidence_ref, 'tcp:5433');
    assert.equal(updated.observed_at, '2026-12-17T11:00:00.000Z');
    assert.equal((await patch(id, { confidence: 0.95 }, { 'If-Match': '"2"' })).headers.etag, '"2"');
  });

  test('PATCH rejects status, reason and weight from a source', async () => {
    const id = String(((await create(edge())).json() as Json).id);
    for (const body of [{ status: 'Confirmed', reason: 'ok' }, { weight: 0.5 }]) {
      const res = await patch(id, body, { 'If-Match': '"1"' });
      assert.equal(res.statusCode, 403);
      assert.equal(code(res), 'FIELD_NOT_WRITABLE');
    }
  });

  test('PATCH preconditions: 428, 412, 404 and 415', async () => {
    const id = String(((await create(edge())).json() as Json).id);
    assert.equal((await patch(id, { confidence: 0.1 })).statusCode, 428);
    assert.equal((await patch(id, { confidence: 0.1 }, { 'If-Match': '"9"' })).statusCode, 412);
    assert.equal((await patch(randomUUID(), { confidence: 0.1 }, { 'If-Match': '"1"' })).statusCode, 404);
    assert.equal((await patch(id, { confidence: 2 }, { 'If-Match': '"1"' })).statusCode, 422);
    const json = await patch(id, { confidence: 0.1 }, { 'If-Match': '"1"', 'Content-Type': 'application/json' });
    assert.equal(json.statusCode, 415);
  });
});
