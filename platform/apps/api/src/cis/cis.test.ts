import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createTestApp, databaseUrl, resetAndSeed, type Seed, type TestApp } from '../testing/support';

const URL = '/api/v1/cis';
type Json = Record<string, unknown>;

describe('CI API', { skip: databaseUrl ? false : 'DATABASE_URL is not set' }, () => {
  let t: TestApp;
  let seed: Seed;
  let n = 0;

  before(async () => {
    t = await createTestApp();
  });
  beforeEach(async () => {
    t.clock.fixed = undefined;
    seed = await resetAndSeed(t.db, { permissions: ['data.read', 'ci.write'] });
  });
  after(async () => {
    await t?.app.close();
  });

  const key = () => `ci-test-key-${++n}-${randomUUID()}`;
  const host = (objectId: string, extra: Json = {}): Json => ({
    type: 'host',
    name: objectId,
    data_source_id: seed.sourceId,
    source_object_id: objectId,
    ...extra,
  });
  const create = (body: Json, headers: Record<string, string> = {}) =>
    t.app.inject({
      method: 'POST',
      url: URL,
      headers: { 'Content-Type': 'application/json', 'X-API-Key': seed.apiKey, 'Idempotency-Key': key(), ...headers },
      payload: JSON.stringify(body),
    });
  const list = (query = '') =>
    t.app.inject({ method: 'GET', url: `${URL}${query}`, headers: { 'X-API-Key': seed.apiKey } });
  const patch = (id: string, body: unknown, headers: Record<string, string> = {}) =>
    t.app.inject({
      method: 'PATCH',
      url: `${URL}/${id}`,
      headers: { 'Content-Type': 'application/merge-patch+json', 'X-API-Key': seed.apiKey, ...headers },
      payload: JSON.stringify(body),
    });
  const code = (res: { json: () => unknown }) => (res.json() as { code: string }).code;

  test('create returns 201 with Location, ETag and a Proposed CI', async () => {
    const res = await create(host('orders-prod-01', { ip_addresses: ['10.0.0.5'], dns_names: ['Orders.Example.com.'] }));
    assert.equal(res.statusCode, 201, res.body);
    const ci = res.json() as Json;
    assert.equal(res.headers.location, `/api/v1/cis/${String(ci.id)}`);
    assert.equal(res.headers.etag, '"1"');
    assert.equal(ci.lifecycle_status, 'Proposed');
    assert.equal(ci.version, 1);
    assert.deepEqual(ci.dns_names, ['orders.example.com']);
  });

  test('the same Idempotency-Key and body return the first response; another body is 409', async () => {
    const headers = { 'Idempotency-Key': 'ci-replay-key-000000001' };
    const first = await create(host('a'), headers);
    const second = await create(host('a'), headers);
    assert.equal(second.statusCode, 201);
    assert.deepEqual(second.json(), first.json());
    assert.equal(second.headers.etag, '"1"');
    const other = await create(host('b'), headers);
    assert.equal(other.statusCode, 409);
    assert.equal(code(other), 'IDEMPOTENCY_CONFLICT');
  });

  test('an existing identity is 409 CI_IDENTITY_CONFLICT with existing_id', async () => {
    const first = (await create(host('dup'))).json() as Json;
    const res = await create(host('dup'));
    assert.equal(res.statusCode, 409);
    assert.equal(code(res), 'CI_IDENTITY_CONFLICT');
    assert.equal((res.json() as Json).existing_id, first.id);
  });

  test('service accounts cannot write business fields or lifecycle, nor other sources', async () => {
    const owner = await create(host('x', { owner_id: randomUUID() }));
    assert.equal(owner.statusCode, 403);
    assert.equal(code(owner), 'FIELD_NOT_WRITABLE');
    const active = await create(host('x', { lifecycle_status: 'Active' }));
    assert.equal(code(active), 'FIELD_NOT_WRITABLE');
    const other = await create(host('x', { data_source_id: randomUUID() }));
    assert.equal(other.statusCode, 403);
    assert.equal(code(other), 'SOURCE_MISMATCH');
    const noObject = await create({ type: 'host', name: 'x', data_source_id: seed.sourceId });
    assert.equal(noObject.statusCode, 422);
  });

  test('invalid bodies, keys and media types are rejected', async () => {
    assert.equal((await create({ type: 'spaceship', name: 'x' })).statusCode, 422);
    assert.equal((await create(host('x', { ip_addresses: ['not-an-ip'] }))).statusCode, 422);
    assert.equal((await create(host('x'), { 'Idempotency-Key': 'short' })).statusCode, 422);
    assert.equal((await create(host('x'), { 'Content-Type': 'application/merge-patch+json' })).statusCode, 415);
  });

  test('lookup by data_source_id and source_object_id returns at most one CI', async () => {
    await create(host('orders-prod-01'));
    await create(host('orders-prod-02'));
    const res = await list(`?data_source_id=${seed.sourceId}&source_object_id=orders-prod-02`);
    assert.equal(res.statusCode, 200);
    const page = res.json() as { items: Json[]; next_cursor: string | null };
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]!.source_object_id, 'orders-prod-02');
    assert.equal(page.next_cursor, null);
    assert.equal((await list('?source_object_id=orders-prod-02')).statusCode, 422);
    assert.equal(code(await list(`?data_source_id=${randomUUID()}`)), 'SOURCE_MISMATCH');
  });

  test('filters by ip, q and type', async () => {
    await create(host('web-1', { ip_addresses: ['10.0.0.1'], dns_names: ['web.example.com'] }));
    await create(host('db-1', { type: 'database', ip_addresses: ['10.0.0.2'] }));
    const names = async (query: string) => ((await list(query)).json() as { items: Json[] }).items.map((ci) => ci.name);
    assert.deepEqual(await names('?ip=10.0.0.2'), ['db-1']);
    assert.deepEqual(await names('?q=WEB.EXAMPLE'), ['web-1']);
    assert.deepEqual(await names('?type=database'), ['db-1']);
    assert.equal((await list('?ip=nope')).statusCode, 422);
    assert.equal((await list('?type=spaceship')).statusCode, 422);
  });

  test('cursor pagination walks every CI once in the requested order', async () => {
    for (const name of ['c', 'a', 'e', 'b', 'd']) await create(host(name));
    const seen: unknown[] = [];
    let cursor: string | null = null;
    do {
      const query: string = `?limit=2&sort=-name${cursor ? `&cursor=${cursor}` : ''}`;
      const res = await list(query);
      assert.equal(res.statusCode, 200, res.body);
      const page = res.json() as { items: Json[]; next_cursor: string | null };
      seen.push(...page.items.map((ci) => ci.name));
      cursor = page.next_cursor;
    } while (cursor);
    assert.deepEqual(seen, ['e', 'd', 'c', 'b', 'a']);
  });

  test('a cursor is rejected when tampered with, reused with other filters, or expired', async () => {
    for (const name of ['a', 'b', 'c']) await create(host(name));
    const cursor = (((await list('?limit=1')).json()) as { next_cursor: string }).next_cursor;
    assert.equal(code(await list('?limit=1&cursor=garbage')), 'INVALID_CURSOR');
    assert.equal(code(await list(`?limit=1&type=host&cursor=${cursor}`)), 'INVALID_CURSOR');
    assert.equal(code(await list(`?limit=1&sort=-name&cursor=${cursor}`)), 'INVALID_CURSOR');
    assert.equal((await list(`?limit=1&cursor=${cursor}`)).statusCode, 200);
    t.clock.fixed = new Date(Date.now() + 16 * 60 * 1000);
    assert.equal(code(await list(`?limit=1&cursor=${cursor}`)), 'INVALID_CURSOR');
  });

  test('GET needs data.read and POST needs ci.write', async () => {
    seed = await resetAndSeed(t.db, { permissions: ['events.ingest'] });
    assert.equal(code(await list()), 'PERMISSION_DENIED');
    assert.equal(code(await create(host('x'))), 'PERMISSION_DENIED');
  });

  test('PATCH merges allowed fields, bumps the version and returns the new ETag', async () => {
    const ci = (await create(host('p', { tags: { env: 'prod', team: 'a' }, technical_attributes: { os: { name: 'linux', build: '1' } } }))).json() as Json;
    const res = await patch(String(ci.id), {
      name: 'p-renamed',
      tags: { team: null, rack: '7' },
      technical_attributes: { os: { build: '2' } },
    }, { 'If-Match': '"1"' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.headers.etag, '"2"');
    const updated = res.json() as Json;
    assert.equal(updated.name, 'p-renamed');
    assert.deepEqual(updated.tags, { env: 'prod', rack: '7' });
    assert.deepEqual(updated.technical_attributes, { os: { name: 'linux', build: '2' } });

    const same = await patch(String(ci.id), { name: 'p-renamed' }, { 'If-Match': '"2"' });
    assert.equal(same.headers.etag, '"2"', 'an unchanged CI keeps its version');
  });

  test('PATCH preconditions: 428 without If-Match, 412 when stale, 404 outside the scope', async () => {
    const ci = (await create(host('p'))).json() as Json;
    assert.equal((await patch(String(ci.id), { name: 'x' })).statusCode, 428);
    assert.equal((await patch(String(ci.id), { name: 'x' }, { 'If-Match': '"7"' })).statusCode, 412);
    assert.equal((await patch(randomUUID(), { name: 'x' }, { 'If-Match': '"1"' })).statusCode, 404);
    assert.equal((await patch('not-a-uuid', { name: 'x' }, { 'If-Match': '"1"' })).statusCode, 404);

    const otherSource = randomUUID();
    await t.db.pool.query(`INSERT INTO data_sources (id, name, type) VALUES ($1, 'other', 'iomp_agent')`, [otherSource]);
    const foreign = randomUUID();
    await t.db.pool.query(
      `INSERT INTO cis (id, type, name, lifecycle_status, version, data_source_id, source_object_id, created_at, updated_at)
       VALUES ($1, 'host', 'foreign', 'Proposed', 1, $2, 'f', now(), now())`,
      [foreign, otherSource],
    );
    assert.equal((await patch(foreign, { name: 'x' }, { 'If-Match': '"1"' })).statusCode, 404);
  });

  test('PATCH rejects people-only, locked and badly typed changes', async () => {
    const ci = (await create(host('p'))).json() as Json;
    const id = String(ci.id);
    const owner = await patch(id, { owner_id: randomUUID() }, { 'If-Match': '"1"' });
    assert.equal(owner.statusCode, 403);
    assert.equal(code(owner), 'FIELD_NOT_WRITABLE');
    assert.equal(code(await patch(id, { lifecycle_status: 'Active' }, { 'If-Match': '"1"' })), 'FIELD_NOT_WRITABLE');

    await t.db.pool.query(`UPDATE cis SET locked_fields = '{name}' WHERE id = $1`, [id]);
    const locked = await patch(id, { name: 'x' }, { 'If-Match': '"1"' });
    assert.equal(locked.statusCode, 403);
    assert.equal(code(locked), 'FIELD_LOCKED');

    assert.equal((await patch(id, { name: 5 }, { 'If-Match': '"1"' })).statusCode, 422);
    assert.equal((await patch(id, { tags: { a: 'b' } }, { 'If-Match': '"1"', 'Content-Type': 'application/json' })).statusCode, 415);
  });
});
