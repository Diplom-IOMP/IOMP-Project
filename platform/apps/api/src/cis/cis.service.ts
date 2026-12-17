import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import type { Schemas } from '@iomp/api-types';
import type { PoolClient } from 'pg';
import type { Principal } from '../auth/api-key.guard';
import { CLOCK, type Clock } from '../common/clock';
import { INVALID_JSON } from '../common/http';
import { requestHash, requireIdempotencyKey, runIdempotent } from '../common/idempotency';
import { ProblemError, type ProblemFieldError, schemaValidationFailed } from '../common/problem';
import { contractEnum, contractValidator, fieldOf } from '../contract/contract';
import { Database } from '../db/database';
import { decodeCursor, encodeCursor, filtersHash } from './cursor';

type CI = Schemas['CI'];
type CIList = Schemas['CIList'];
type CICreate = Schemas['CICreate'];
type CIPatch = Schemas['CIPatch'];

// Fields only people may write (ADR-CT-001 GAP-AG-003). A service account sending them gets 403.
const PEOPLE_ONLY_CREATE = ['owner_id', 'support_group_id', 'criticality', 'location_id'] as const;
const SOURCE_WRITABLE_PATCH = new Set([
  'name',
  'ip_addresses',
  'dns_names',
  'tags',
  'technical_attributes',
  'last_synced_at',
]);

const SORT_COLUMNS: Record<string, string> = { name: 'name', updated_at: 'updated_at', id: 'id' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface CiRow {
  id: string;
  type: string;
  name: string;
  lifecycle_status: string;
  version: number;
  owner_id: string | null;
  support_group_id: string | null;
  criticality: number | null;
  environment: string | null;
  location_id: string | null;
  ip_addresses: string[];
  dns_names: string[];
  tags: Record<string, string>;
  data_source_id: string | null;
  source_object_id: string | null;
  last_synced_at: Date | null;
  technical_attributes: Record<string, unknown>;
  schema_version: string;
  locked_fields: string[];
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export interface CiResult {
  status: number;
  body: CI;
}

export type ListQuery = Record<string, string | string[] | undefined>;

function toCi(row: CiRow): CI {
  return {
    id: row.id,
    type: row.type as CI['type'],
    name: row.name,
    lifecycle_status: row.lifecycle_status as CI['lifecycle_status'],
    version: row.version,
    owner_id: row.owner_id,
    support_group_id: row.support_group_id,
    criticality: row.criticality,
    environment: row.environment,
    location_id: row.location_id,
    ip_addresses: row.ip_addresses,
    dns_names: row.dns_names,
    tags: row.tags,
    data_source_id: row.data_source_id,
    source_object_id: row.source_object_id,
    last_synced_at: row.last_synced_at?.toISOString() ?? null,
    technical_attributes: row.technical_attributes as CI['technical_attributes'],
    schema_version: row.schema_version,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    deleted_at: row.deleted_at?.toISOString() ?? null,
  };
}

function validationErrors(validate: ReturnType<typeof contractValidator>): ProblemFieldError[] {
  return (validate.errors ?? []).map((error) => ({ field: fieldOf(error), code: 'INVALID_FIELD', detail: error.message }));
}

function notWritable(fields: string[]): ProblemError {
  return new ProblemError(403, 'FIELD_NOT_WRITABLE', 'Field is not writable by this principal', {
    detail: 'Business fields and lifecycle are set by people, not by sources',
    errors: fields.map((field) => ({ field: `/${field}`, code: 'FIELD_NOT_WRITABLE' })),
  });
}

function sourceMismatch(): ProblemError {
  return new ProblemError(403, 'SOURCE_MISMATCH', 'Credential is not bound to this source', {
    detail: 'data_source_id is not bound to the API key',
  });
}

function notFound(): ProblemError {
  return new ProblemError(404, 'NOT_FOUND', 'Not found', { detail: 'No such CI in the caller scope' });
}

// IP addresses are checked, DNS names are stored as lowercase FQDN without the trailing dot.
function normalizeAddresses(ips: string[] | undefined, dns: string[] | undefined): { ips: string[]; dns: string[] } {
  const bad = (ips ?? []).map((ip, i) => [ip, i] as const).filter(([ip]) => isIP(ip) === 0);
  if (bad.length > 0) {
    throw schemaValidationFailed(
      bad.map(([, i]) => ({ field: `/ip_addresses/${i}`, code: 'INVALID_FIELD', detail: 'Not an IPv4 or IPv6 address' })),
    );
  }
  return {
    ips: [...new Set(ips ?? [])],
    dns: [...new Set((dns ?? []).map((name) => name.toLowerCase().replace(/\.$/, '')))],
  };
}

// RFC 7386 JSON Merge Patch for nested objects: null removes a key, objects merge, the rest replaces.
function mergePatch(target: unknown, patch: unknown): unknown {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const result: Record<string, unknown> =
    target !== null && typeof target === 'object' && !Array.isArray(target) ? { ...(target as object) } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else result[key] = mergePatch(result[key], value);
  }
  return result;
}

// GET/POST /api/v1/cis and PATCH /api/v1/cis/{id} (contract iomp-v1, ADR-CT-001 GAP-AG-003).
// The only principals so far are service accounts: they see and change the CIs of their sources.
@Injectable()
export class CisService {
  constructor(
    private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async list(principal: Principal, query: ListQuery): Promise<CIList> {
    const one = (name: string): string | undefined => {
      const value = query[name];
      if (Array.isArray(value)) throw schemaValidationFailed([{ field: name, code: 'INVALID_FIELD', detail: 'Repeated parameter' }]);
      return value;
    };
    const invalid = (field: string, detail: string) =>
      schemaValidationFailed([{ field, code: 'INVALID_FIELD', detail }], `Invalid query parameter ${field}`);

    const limitText = one('limit') ?? '50';
    const limit = Number(limitText);
    if (!/^[0-9]+$/.test(limitText) || limit < 1 || limit > 200) throw invalid('limit', 'Integer from 1 to 200');

    const sortText = one('sort') ?? 'name,id';
    const sort = sortText.split(',').map((part) => ({
      field: part.replace(/^-/, ''),
      desc: part.startsWith('-'),
    }));
    const fields = sort.map((s) => s.field);
    if (fields.some((f) => !SORT_COLUMNS[f]) || new Set(fields).size !== fields.length) {
      throw invalid('sort', 'Comma-separated name, updated_at, id; "-" for descending; no repeats');
    }
    if (!fields.includes('id')) sort.push({ field: 'id', desc: false });

    const where: string[] = ['deleted_at IS NULL', 'data_source_id = ANY($1::uuid[])'];
    const params: unknown[] = [principal.sourceIds];
    const add = (sql: (n: string) => string, value: unknown) => {
      params.push(value);
      where.push(sql(`$${params.length}`));
    };

    const filters: Record<string, string> = {};
    const q = one('q');
    if (q !== undefined) {
      if (q.length > 512) throw invalid('q', 'At most 512 characters');
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      add((n) => `(name ILIKE ${n} OR EXISTS (SELECT 1 FROM unnest(dns_names) d WHERE d ILIKE ${n}))`, like);
      filters.q = q;
    }
    const type = one('type');
    if (type !== undefined) {
      if (!contractEnum('CIType').includes(type)) throw invalid('type', 'Unknown CI type');
      add((n) => `type = ${n}`, type);
      filters.type = type;
    }
    const environment = one('environment');
    if (environment !== undefined) {
      add((n) => `environment = ${n}`, environment);
      filters.environment = environment;
    }
    const ownerId = one('owner_id');
    if (ownerId !== undefined) {
      if (!UUID.test(ownerId)) throw invalid('owner_id', 'Must be a UUID');
      add((n) => `owner_id = ${n}`, ownerId);
      filters.owner_id = ownerId;
    }
    const ip = one('ip');
    if (ip !== undefined) {
      if (isIP(ip) === 0) throw invalid('ip', 'Must be an IPv4 or IPv6 address');
      add((n) => `${n} = ANY(ip_addresses)`, ip);
      filters.ip = ip;
    }
    const dataSourceId = one('data_source_id');
    if (dataSourceId !== undefined) {
      if (!UUID.test(dataSourceId)) throw invalid('data_source_id', 'Must be a UUID');
      if (!principal.sourceIds.includes(dataSourceId.toLowerCase())) throw sourceMismatch();
      add((n) => `data_source_id = ${n}`, dataSourceId);
      filters.data_source_id = dataSourceId.toLowerCase();
    }
    const sourceObjectId = one('source_object_id');
    if (sourceObjectId !== undefined) {
      if (dataSourceId === undefined) throw invalid('source_object_id', 'Only together with data_source_id');
      if (sourceObjectId.length > 256) throw invalid('source_object_id', 'At most 256 characters');
      add((n) => `source_object_id = ${n}`, sourceObjectId);
      filters.source_object_id = sourceObjectId;
    }

    const now = this.clock.now();
    const sortKey = sort.map((s) => `${s.desc ? '-' : ''}${s.field}`).join(',');
    const hash = filtersHash(filters);
    const cursor = one('cursor');
    if (cursor !== undefined) {
      const last = decodeCursor(cursor, sortKey, hash, sort.length, now);
      // Keyset condition: (a > x) OR (a = x AND b > y) OR ..., with < for descending fields.
      const cast = (field: string) => (field === 'updated_at' ? '::timestamptz' : field === 'id' ? '::uuid' : '');
      const values = last.map((value, i) => {
        params.push(value);
        return `$${params.length}${cast(sort[i]!.field)}`;
      });
      const branches = sort.map((s, i) => {
        const equal = sort.slice(0, i).map((p, j) => `${SORT_COLUMNS[p.field]} = ${values[j]}`);
        return [...equal, `${SORT_COLUMNS[s.field]} ${s.desc ? '<' : '>'} ${values[i]}`].join(' AND ');
      });
      where.push(`(${branches.map((b) => `(${b})`).join(' OR ')})`);
    }

    params.push(limit + 1);
    const { rows } = await this.db.pool.query<CiRow>(
      `SELECT * FROM cis WHERE ${where.join(' AND ')}
        ORDER BY ${sort.map((s) => `${SORT_COLUMNS[s.field]} ${s.desc ? 'DESC' : 'ASC'}`).join(', ')}
        LIMIT $${params.length}`,
      params,
    );
    const page = rows.slice(0, limit);
    const lastRow = page[page.length - 1];
    const next =
      rows.length > limit && lastRow
        ? encodeCursor(
            sortKey,
            hash,
            sort.map((s) => (s.field === 'updated_at' ? lastRow.updated_at.toISOString() : String(lastRow[s.field as 'name' | 'id']))),
            now,
          )
        : null;
    return { items: page.map(toCi), next_cursor: next };
  }

  async create(
    principal: Principal,
    idempotencyKey: string | string[] | undefined,
    body: unknown,
    rawBody: Buffer | undefined,
  ): Promise<CiResult> {
    const key = requireIdempotencyKey(idempotencyKey);
    if (body === INVALID_JSON || body === undefined) {
      throw schemaValidationFailed([{ code: 'INVALID_JSON' }], 'Body is not valid JSON');
    }
    const validate = contractValidator('CICreate');
    if (!validate(body)) throw schemaValidationFailed(validationErrors(validate));
    const input = body as CICreate;

    const forbidden: string[] = PEOPLE_ONLY_CREATE.filter((field) => input[field] !== undefined);
    if (input.lifecycle_status !== undefined && input.lifecycle_status !== 'Proposed') forbidden.push('lifecycle_status');
    if (forbidden.length > 0) throw notWritable(forbidden);

    if (input.data_source_id === undefined || input.source_object_id === undefined) {
      const missing = input.data_source_id === undefined ? '/data_source_id' : '/source_object_id';
      throw schemaValidationFailed(
        [{ field: missing, code: 'REQUIRED' }],
        'A service account creates discovered CIs: data_source_id and source_object_id are required',
      );
    }
    if (!principal.sourceIds.includes(input.data_source_id.toLowerCase())) throw sourceMismatch();
    const { ips, dns } = normalizeAddresses(input.ip_addresses, input.dns_names);

    return runIdempotent<CI>(
      this.db,
      () => this.clock.now(),
      { principalId: principal.serviceAccountId, method: 'POST', path: '/api/v1/cis', key },
      requestHash(rawBody, body),
      async (tx, now) => {
        const { rows } = await tx.query<CiRow>(
          `INSERT INTO cis (id, type, name, lifecycle_status, version, environment, ip_addresses, dns_names, tags,
             data_source_id, source_object_id, technical_attributes, schema_version, created_at, updated_at)
           VALUES ($1, $2, $3, 'Proposed', 1, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)
           ON CONFLICT (data_source_id, source_object_id) WHERE deleted_at IS NULL DO NOTHING
           RETURNING *`,
          [
            randomUUID(),
            input.type,
            input.name,
            input.environment ?? null,
            ips,
            dns,
            JSON.stringify(input.tags ?? {}),
            input.data_source_id,
            input.source_object_id,
            JSON.stringify(input.technical_attributes ?? {}),
            input.schema_version ?? '1.0',
            now,
          ],
        );
        if (!rows[0]) throw await this.identityConflict(tx, input.data_source_id!, input.source_object_id!);
        return { status: 201, body: toCi(rows[0]) };
      },
    );
  }

  async patch(
    principal: Principal,
    id: string,
    ifMatch: string | string[] | undefined,
    body: unknown,
  ): Promise<CiResult> {
    if (typeof ifMatch !== 'string' || ifMatch.trim() === '') {
      throw new ProblemError(428, 'PRECONDITION_REQUIRED', 'If-Match is required', {
        detail: 'Send If-Match with the current ETag, the quoted version',
      });
    }
    if (body === INVALID_JSON || body === undefined) {
      throw schemaValidationFailed([{ code: 'INVALID_JSON' }], 'Body is not valid JSON');
    }
    const validate = contractValidator('CIPatch');
    if (!validate(body)) throw schemaValidationFailed(validationErrors(validate));
    const patch = body as CIPatch & Record<string, unknown>;
    const fields = Object.keys(patch);
    const forbidden = fields.filter((field) => !SOURCE_WRITABLE_PATCH.has(field));
    if (forbidden.length > 0) throw notWritable(forbidden);
    if (!UUID.test(id)) throw notFound();

    return this.db.transaction(async (tx) => {
      const { rows } = await tx.query<CiRow>(
        `SELECT * FROM cis WHERE id = $1 AND deleted_at IS NULL AND data_source_id = ANY($2::uuid[]) FOR UPDATE`,
        [id, principal.sourceIds],
      );
      const row = rows[0];
      if (!row) throw notFound();
      if (ifMatch.trim() !== `"${row.version}"`) {
        throw new ProblemError(412, 'PRECONDITION_FAILED', 'Version mismatch', {
          detail: `If-Match does not match the current version "${row.version}"`,
        });
      }
      const locked = fields.filter((field) => row.locked_fields.includes(field));
      if (locked.length > 0) {
        throw new ProblemError(403, 'FIELD_LOCKED', 'Field is locked', {
          detail: 'A person locked these fields against source updates',
          errors: locked.map((field) => ({ field: `/${field}`, code: 'FIELD_LOCKED' })),
        });
      }

      const { ips, dns } = normalizeAddresses(patch.ip_addresses ?? row.ip_addresses, patch.dns_names ?? row.dns_names);
      const next = {
        name: patch.name ?? row.name,
        ip_addresses: ips,
        dns_names: dns,
        tags: patch.tags === undefined ? row.tags : (mergePatch(row.tags, patch.tags) as Record<string, string>),
        technical_attributes:
          patch.technical_attributes === undefined
            ? row.technical_attributes
            : (mergePatch(row.technical_attributes, patch.technical_attributes) as Record<string, unknown>),
        last_synced_at: patch.last_synced_at === undefined ? row.last_synced_at : new Date(patch.last_synced_at),
      };
      const unchanged =
        next.name === row.name &&
        JSON.stringify(next.ip_addresses) === JSON.stringify(row.ip_addresses) &&
        JSON.stringify(next.dns_names) === JSON.stringify(row.dns_names) &&
        JSON.stringify(next.tags) === JSON.stringify(row.tags) &&
        JSON.stringify(next.technical_attributes) === JSON.stringify(row.technical_attributes) &&
        next.last_synced_at?.getTime() === row.last_synced_at?.getTime();
      if (unchanged) return { status: 200, body: toCi(row) };

      const updated = await tx.query<CiRow>(
        `UPDATE cis SET name = $2, ip_addresses = $3, dns_names = $4, tags = $5, technical_attributes = $6,
           last_synced_at = $7, version = version + 1, updated_at = $8
         WHERE id = $1 RETURNING *`,
        [
          id,
          next.name,
          next.ip_addresses,
          next.dns_names,
          JSON.stringify(next.tags),
          JSON.stringify(next.technical_attributes),
          next.last_synced_at,
          this.clock.now(),
        ],
      );
      return { status: 200, body: toCi(updated.rows[0]!) };
    });
  }

  private async identityConflict(tx: PoolClient, sourceId: string, objectId: string): Promise<ProblemError> {
    const { rows } = await tx.query<{ id: string }>(
      'SELECT id FROM cis WHERE data_source_id = $1 AND source_object_id = $2 AND deleted_at IS NULL',
      [sourceId, objectId],
    );
    return new ProblemError(409, 'CI_IDENTITY_CONFLICT', 'A CI with this identity exists', {
      detail: 'Reconcile with the existing CI instead of creating another one',
      extensions: { existing_id: rows[0]?.id },
    });
  }
}
