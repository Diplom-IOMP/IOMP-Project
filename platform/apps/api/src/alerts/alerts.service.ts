import { Inject, Injectable } from '@nestjs/common';
import type { Schemas } from '@iomp/api-types';
import type { Principal } from '../auth/api-key.guard';
import { decodeCursor, encodeCursor, filtersHash } from '../cis/cursor';
import { CLOCK, type Clock } from '../common/clock';
import { INVALID_JSON } from '../common/http';
import { requestHash, requireIdempotencyKey, runIdempotent } from '../common/idempotency';
import { ProblemError, schemaValidationFailed } from '../common/problem';
import { contractEnum, contractValidator, fieldOf } from '../contract/contract';
import { Database } from '../db/database';

type Alert = Schemas['Alert'];
type AlertList = Schemas['AlertList'];
type AlertAcknowledgmentCreate = Schemas['AlertAcknowledgmentCreate'];

export type ListQuery = Record<string, string | string[] | undefined>;

export interface AlertResult {
  status: number;
  body: Alert;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Sort field -> column and the cast of its cursor value.
const SORT_COLUMNS: Record<string, { column: string; cast: string }> = {
  severity: { column: 'severity_rank', cast: '::smallint' },
  last_seen_at: { column: 'last_seen_at', cast: '::timestamptz' },
  first_seen_at: { column: 'first_seen_at', cast: '::timestamptz' },
  id: { column: 'id', cast: '::uuid' },
};

interface AlertRow {
  id: string;
  fingerprint: string;
  cycle: number;
  status: 'Active' | 'Cleared';
  severity: string;
  severity_rank: number;
  event_type: string;
  title: string;
  source_id: string;
  source_object_id: string | null;
  condition_id: string | null;
  ci_id: string | null;
  first_seen_at: Date;
  last_seen_at: Date;
  event_count: number;
  opening_event_id: string;
  last_event_id: string;
  recovery_event_id: string | null;
  cleared_at: Date | null;
  acknowledged_at: Date | null;
  acknowledged_by: string | null;
  acknowledgment_reason: string | null;
  suppressed_until: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

function toAlert(row: AlertRow): Alert {
  return {
    id: row.id,
    fingerprint: row.fingerprint,
    cycle: row.cycle,
    status: row.status,
    severity: row.severity as Alert['severity'],
    event_type: row.event_type,
    title: row.title,
    source_id: row.source_id,
    source_object_id: row.source_object_id,
    condition_id: row.condition_id,
    ci_id: row.ci_id,
    first_seen_at: row.first_seen_at.toISOString(),
    last_seen_at: row.last_seen_at.toISOString(),
    event_count: row.event_count,
    opening_event_id: row.opening_event_id,
    last_event_id: row.last_event_id,
    recovery_event_id: row.recovery_event_id,
    cleared_at: row.cleared_at?.toISOString() ?? null,
    acknowledgment: row.acknowledged_at
      ? {
          acknowledged_at: row.acknowledged_at.toISOString(),
          actor: row.acknowledged_by ?? '',
          reason: row.acknowledgment_reason ?? '',
        }
      : null,
    suppressed_until: row.suppressed_until?.toISOString() ?? null,
    version: row.version,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

function notFound(): ProblemError {
  return new ProblemError(404, 'NOT_FOUND', 'Not found', { detail: 'No such alert in the caller scope' });
}

// GET /api/v1/alerts and POST /api/v1/alerts/{id}/acknowledgments (contract iomp-v1).
// Alerts are created by ingest (alert-lifecycle.ts). A service account sees the alerts of its sources.
@Injectable()
export class AlertsService {
  constructor(
    private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async list(principal: Principal, query: ListQuery): Promise<AlertList> {
    const one = (name: string): string | undefined => {
      const value = query[name];
      if (Array.isArray(value)) throw invalid(name, 'Repeated parameter');
      return value;
    };
    const bool = (name: string): boolean | undefined => {
      const value = one(name);
      if (value === undefined) return undefined;
      if (value !== 'true' && value !== 'false') throw invalid(name, 'true or false');
      return value === 'true';
    };

    const limitText = one('limit') ?? '50';
    const limit = Number(limitText);
    if (!/^[0-9]+$/.test(limitText) || limit < 1 || limit > 200) throw invalid('limit', 'Integer from 1 to 200');

    const sortText = one('sort') ?? '-severity,-last_seen_at,id';
    const sort = sortText.split(',').map((part) => ({ field: part.replace(/^-/, ''), desc: part.startsWith('-') }));
    const fields = sort.map((s) => s.field);
    if (fields.some((f) => !SORT_COLUMNS[f]) || new Set(fields).size !== fields.length) {
      throw invalid('sort', 'Comma-separated severity, last_seen_at, first_seen_at, id; "-" for descending; no repeats');
    }
    if (!fields.includes('id')) sort.push({ field: 'id', desc: false });

    const now = this.clock.now();
    const where: string[] = ['source_id = ANY($1::uuid[])'];
    const params: unknown[] = [principal.sourceIds];
    const add = (sql: (n: string) => string, value: unknown) => {
      params.push(value);
      where.push(sql(`$${params.length}`));
    };
    const filters: Record<string, unknown> = {};

    const status = one('status');
    if (status !== undefined) {
      if (!contractEnum('AlertStatus').includes(status)) throw invalid('status', 'Active or Cleared');
      add((n) => `status = ${n}`, status);
      filters.status = status;
    }
    const severity = one('severity');
    if (severity !== undefined) {
      const values = [...new Set(severity.split(','))];
      const allowed = contractEnum('Severity');
      if (values.some((v) => !allowed.includes(v))) throw invalid('severity', `Comma-separated ${allowed.join(', ')}`);
      add((n) => `severity = ANY(${n}::text[])`, values);
      filters.severity = [...values].sort();
    }
    const suppressed = bool('suppressed');
    if (suppressed !== undefined) {
      params.push(now);
      const n = `$${params.length}`;
      where.push(suppressed ? `suppressed_until > ${n}` : `(suppressed_until IS NULL OR suppressed_until <= ${n})`);
      filters.suppressed = suppressed;
    }
    const acknowledged = bool('acknowledged');
    if (acknowledged !== undefined) {
      where.push(acknowledged ? 'acknowledged_at IS NOT NULL' : 'acknowledged_at IS NULL');
      filters.acknowledged = acknowledged;
    }
    for (const name of ['ci_id', 'source_id'] as const) {
      const value = one(name);
      if (value === undefined) continue;
      if (!UUID.test(value)) throw invalid(name, 'Must be a UUID');
      add((n) => `${name} = ${n}`, value.toLowerCase());
      filters[name] = value.toLowerCase();
    }
    const fp = one('fingerprint');
    if (fp !== undefined) {
      add((n) => `fingerprint = ${n}`, fp);
      filters.fingerprint = fp;
    }
    const q = one('q');
    if (q !== undefined) {
      if (q.length > 512) throw invalid('q', 'At most 512 characters');
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      if (UUID.test(q)) {
        params.push(like, q.toLowerCase());
        where.push(`(title ILIKE $${params.length - 1} OR id = $${params.length}::uuid)`);
      } else {
        add((n) => `title ILIKE ${n}`, like);
      }
      filters.q = q;
    }

    const sortKey = sort.map((s) => `${s.desc ? '-' : ''}${s.field}`).join(',');
    const hash = filtersHash(filters);
    const cursor = one('cursor');
    if (cursor !== undefined) {
      const last = decodeCursor(cursor, sortKey, hash, sort.length, now);
      // Keyset condition: (a > x) OR (a = x AND b > y) OR ..., with < for descending fields.
      const values = last.map((value, i) => {
        params.push(value);
        return `$${params.length}${SORT_COLUMNS[sort[i]!.field]!.cast}`;
      });
      const branches = sort.map((s, i) => {
        const equal = sort.slice(0, i).map((p, j) => `${SORT_COLUMNS[p.field]!.column} = ${values[j]}`);
        return [...equal, `${SORT_COLUMNS[s.field]!.column} ${s.desc ? '<' : '>'} ${values[i]}`].join(' AND ');
      });
      where.push(`(${branches.map((b) => `(${b})`).join(' OR ')})`);
    }

    params.push(limit + 1);
    const { rows } = await this.db.pool.query<AlertRow>(
      `SELECT * FROM alerts WHERE ${where.join(' AND ')}
        ORDER BY ${sort.map((s) => `${SORT_COLUMNS[s.field]!.column} ${s.desc ? 'DESC' : 'ASC'}`).join(', ')}
        LIMIT $${params.length}`,
      params,
    );
    const page = rows.slice(0, limit);
    const lastRow = page[page.length - 1];
    const keyOf = (row: AlertRow, field: string): string => {
      if (field === 'severity') return String(row.severity_rank);
      if (field === 'last_seen_at') return row.last_seen_at.toISOString();
      if (field === 'first_seen_at') return row.first_seen_at.toISOString();
      return row.id;
    };
    const next =
      rows.length > limit && lastRow
        ? encodeCursor(sortKey, hash, sort.map((s) => keyOf(lastRow, s.field)), now)
        : null;
    return { items: page.map(toAlert), next_cursor: next };
  }

  async acknowledge(
    principal: Principal,
    id: string,
    idempotencyKey: string | string[] | undefined,
    ifMatch: string | string[] | undefined,
    body: unknown,
    rawBody: Buffer | undefined,
  ): Promise<AlertResult> {
    const key = requireIdempotencyKey(idempotencyKey);
    if (typeof ifMatch !== 'string' || ifMatch.trim() === '') {
      throw new ProblemError(428, 'PRECONDITION_REQUIRED', 'If-Match is required', {
        detail: 'Send If-Match with the current ETag, the quoted version',
      });
    }
    if (body === INVALID_JSON || body === undefined) {
      throw schemaValidationFailed([{ code: 'INVALID_JSON' }], 'Body is not valid JSON');
    }
    const validate = contractValidator('AlertAcknowledgmentCreate');
    if (!validate(body)) {
      throw schemaValidationFailed(
        (validate.errors ?? []).map((error) => ({ field: fieldOf(error), code: 'INVALID_FIELD', detail: error.message })),
      );
    }
    const input = body as AlertAcknowledgmentCreate;
    if (!UUID.test(id)) throw notFound();
    const alertId = id.toLowerCase();

    // A retry with the same key returns the first answer, even though the version has moved on.
    return runIdempotent<Alert>(
      this.db,
      () => this.clock.now(),
      {
        principalId: principal.serviceAccountId,
        method: 'POST',
        path: `/api/v1/alerts/${alertId}/acknowledgments`,
        key,
      },
      requestHash(rawBody, body),
      async (tx, now) => {
        const { rows } = await tx.query<AlertRow>(
          'SELECT * FROM alerts WHERE id = $1 AND source_id = ANY($2::uuid[]) FOR UPDATE',
          [alertId, principal.sourceIds],
        );
        const row = rows[0];
        if (!row) throw notFound();
        if (ifMatch.trim() !== `"${row.version}"`) {
          throw new ProblemError(412, 'PRECONDITION_FAILED', 'Version mismatch', {
            detail: `If-Match does not match the current version "${row.version}"`,
          });
        }
        if (row.status !== 'Active') {
          throw new ProblemError(409, 'ALERT_NOT_ACTIVE', 'Alert is not active', {
            detail: 'A cleared alert cannot be acknowledged',
          });
        }
        if (row.acknowledged_at) {
          throw new ProblemError(409, 'ALERT_ALREADY_ACKNOWLEDGED', 'Alert is already acknowledged', {
            detail: 'This alert cycle is already acknowledged',
          });
        }
        const updated = await tx.query<AlertRow>(
          `UPDATE alerts SET acknowledged_at = $2, acknowledged_by = $3, acknowledgment_reason = $4,
             version = version + 1, updated_at = $2
           WHERE id = $1 RETURNING *`,
          [alertId, now, `service_account:${principal.serviceAccountId}`, input.reason],
        );
        return { status: 200, body: toAlert(updated.rows[0]!) };
      },
    );
  }
}

function invalid(field: string, detail: string): ProblemError {
  return schemaValidationFailed([{ field, code: 'INVALID_FIELD', detail }], `Invalid query parameter ${field}`);
}
