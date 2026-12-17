import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Schemas } from '@iomp/api-types';
import type { PoolClient } from 'pg';
import type { Principal } from '../auth/api-key.guard';
import { CLOCK, type Clock } from '../common/clock';
import { INVALID_JSON } from '../common/http';
import { requestHash, requireIdempotencyKey, runIdempotent } from '../common/idempotency';
import { ProblemError, type ProblemFieldError, schemaValidationFailed } from '../common/problem';
import { contractValidator, fieldOf } from '../contract/contract';
import { Database } from '../db/database';

type Relationship = Schemas['Relationship'];
type RelationshipCreate = Schemas['RelationshipCreate'];
type RelationshipPatch = Schemas['RelationshipPatch'];
type Evidence = Schemas['Evidence'];

// Default failure propagation per type (platform spec 4.3). Types that propagate only with an
// explicit rule (uses, serves, member_of) start as false.
const PROPAGATES_BY_DEFAULT = new Set(['depends_on', 'hosts', 'runs_on', 'routes_through', 'exposes']);
// What a source may refresh on its own edges (ADR-CT-001 GAP-AG-007). Status and weight are for people.
const SOURCE_WRITABLE_PATCH = new Set(['confidence', 'evidence', 'observed_at']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RelationshipRow {
  id: string;
  from_ci_id: string;
  to_ci_id: string;
  type: string;
  direction: string;
  status: string;
  weight: number;
  criticality: number | null;
  confidence: number;
  propagates_failure: boolean;
  source_id: string | null;
  evidence: Evidence;
  evidence_ref: string | null;
  valid_from: Date;
  valid_to: Date | null;
  observed_at: Date | null;
  version: number;
  author: string;
}

export interface RelationshipResult {
  status: number;
  body: Relationship;
}

function toRelationship(row: RelationshipRow): Relationship {
  return {
    id: row.id,
    from_ci_id: row.from_ci_id,
    to_ci_id: row.to_ci_id,
    type: row.type as Relationship['type'],
    direction: row.direction as Relationship['direction'],
    status: row.status as Relationship['status'],
    weight: row.weight,
    criticality: row.criticality,
    confidence: row.confidence,
    propagates_failure: row.propagates_failure,
    source_id: row.source_id,
    evidence: row.evidence,
    evidence_ref: row.evidence_ref,
    valid_from: row.valid_from.toISOString(),
    valid_to: row.valid_to?.toISOString() ?? null,
    observed_at: row.observed_at?.toISOString() ?? null,
    version: row.version,
    author: row.author,
  };
}

function validationErrors(validate: ReturnType<typeof contractValidator>): ProblemFieldError[] {
  return (validate.errors ?? []).map((error) => ({ field: fieldOf(error), code: 'INVALID_FIELD', detail: error.message }));
}

function invalid(field: string, detail: string): ProblemError {
  return schemaValidationFailed([{ field, code: 'INVALID_FIELD', detail }], detail);
}

function notFound(): ProblemError {
  return new ProblemError(404, 'NOT_FOUND', 'Not found', { detail: 'No such relationship in the caller scope' });
}

// Same evidence = same kind and ref. A rejected edge is recreated only with new evidence
// (FR-TOPOLOGY-002).
const sameEvidence = (a: Evidence, b: Evidence) => a.kind === b.kind && (a.ref ?? null) === (b.ref ?? null);

// POST /api/v1/topology/relationships and PATCH /api/v1/topology/relationships/{id}
// (contract iomp-v1, ADR-CT-001 GAP-AG-007). The only principals so far are service accounts.
@Injectable()
export class RelationshipsService {
  constructor(
    private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async create(
    principal: Principal,
    idempotencyKey: string | string[] | undefined,
    body: unknown,
    rawBody: Buffer | undefined,
  ): Promise<RelationshipResult> {
    const key = requireIdempotencyKey(idempotencyKey);
    if (body === INVALID_JSON || body === undefined) {
      throw schemaValidationFailed([{ code: 'INVALID_JSON' }], 'Body is not valid JSON');
    }
    const validate = contractValidator('RelationshipCreate');
    if (!validate(body)) throw schemaValidationFailed(validationErrors(validate));
    const input = body as RelationshipCreate;
    if (input.from_ci_id.toLowerCase() === input.to_ci_id.toLowerCase()) {
      throw invalid('/to_ci_id', 'A relationship cannot connect a CI to itself');
    }
    if (input.direction === 'undirected' && input.type !== 'connects_to') {
      throw invalid('/direction', 'Only connects_to may be undirected');
    }
    // An undirected edge is stored as a canonical ordered pair, so A-B and B-A are one edge.
    const [from, to] =
      input.direction === 'undirected'
        ? [input.from_ci_id, input.to_ci_id].map((id) => id.toLowerCase()).sort()
        : [input.from_ci_id.toLowerCase(), input.to_ci_id.toLowerCase()];

    return runIdempotent<Relationship>(
      this.db,
      () => this.clock.now(),
      { principalId: principal.serviceAccountId, method: 'POST', path: '/api/v1/topology/relationships', key },
      requestHash(rawBody, body),
      async (tx, now) => {
        const sourceId = await this.edgeSource(tx, principal, input.from_ci_id, input.to_ci_id);
        // Serializes creates of one canonical key, so the rejected-edge check below cannot race.
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`relationship\n${from}\n${to}\n${input.type}`]);

        const existing = await tx.query<{ id: string; status: string; evidence: Evidence }>(
          `SELECT id, status, evidence FROM relationships
            WHERE from_ci_id = $1 AND to_ci_id = $2 AND type = $3 AND status IN ('Proposed', 'Confirmed', 'Rejected')
            ORDER BY (status = 'Rejected'), recorded_at DESC`,
          [from, to, input.type],
        );
        const active = existing.rows.find((row) => row.status !== 'Rejected');
        const rejected = existing.rows.find(
          (row) => row.status === 'Rejected' && sameEvidence(row.evidence, input.evidence),
        );
        const conflict = active ?? rejected;
        if (conflict) {
          throw new ProblemError(409, 'RELATIONSHIP_EXISTS', 'The relationship exists', {
            detail: active
              ? 'An active relationship with this key exists; refresh it with PATCH'
              : 'This relationship was rejected; it is recreated only with new evidence',
            extensions: { existing_id: conflict.id },
          });
        }

        const { rows } = await tx.query<RelationshipRow>(
          `INSERT INTO relationships (id, from_ci_id, to_ci_id, type, direction, status, confidence, propagates_failure,
             source_id, evidence, evidence_ref, valid_from, observed_at, version, author, recorded_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'Proposed', $6, $7, $8, $9, $10, $11, $12, 1, $13, $11, $11)
           RETURNING *`,
          [
            randomUUID(),
            from,
            to,
            input.type,
            input.direction,
            input.confidence,
            PROPAGATES_BY_DEFAULT.has(input.type),
            sourceId,
            JSON.stringify(input.evidence),
            input.evidence.ref ?? null,
            now,
            input.evidence.observed_at ? new Date(input.evidence.observed_at) : now,
            `service_account:${principal.serviceAccountId}`,
          ],
        );
        return { status: 201, body: toRelationship(rows[0]!) };
      },
    );
  }

  async patch(
    principal: Principal,
    id: string,
    ifMatch: string | string[] | undefined,
    body: unknown,
  ): Promise<RelationshipResult> {
    if (typeof ifMatch !== 'string' || ifMatch.trim() === '') {
      throw new ProblemError(428, 'PRECONDITION_REQUIRED', 'If-Match is required', {
        detail: 'Send If-Match with the current ETag, the quoted version',
      });
    }
    if (body === INVALID_JSON || body === undefined) {
      throw schemaValidationFailed([{ code: 'INVALID_JSON' }], 'Body is not valid JSON');
    }
    const validate = contractValidator('RelationshipPatch');
    if (!validate(body)) throw schemaValidationFailed(validationErrors(validate));
    const patch = body as RelationshipPatch;
    const forbidden = Object.keys(patch).filter((field) => !SOURCE_WRITABLE_PATCH.has(field));
    if (forbidden.length > 0) {
      throw new ProblemError(403, 'FIELD_NOT_WRITABLE', 'Field is not writable by this principal', {
        detail: 'Status, reason and weight are decided by people',
        errors: forbidden.map((field) => ({ field: `/${field}`, code: 'FIELD_NOT_WRITABLE' })),
      });
    }
    if (!UUID.test(id)) throw notFound();

    return this.db.transaction(async (tx) => {
      const { rows } = await tx.query<RelationshipRow>(
        'SELECT * FROM relationships WHERE id = $1 AND source_id = ANY($2::uuid[]) FOR UPDATE',
        [id, principal.sourceIds],
      );
      const row = rows[0];
      if (!row) throw notFound();
      if (ifMatch.trim() !== `"${row.version}"`) {
        throw new ProblemError(412, 'PRECONDITION_FAILED', 'Version mismatch', {
          detail: `If-Match does not match the current version "${row.version}"`,
        });
      }

      // A refresh never touches status, so a person's Confirmed or Rejected decision stays.
      const evidence = patch.evidence ?? row.evidence;
      const next = {
        confidence: patch.confidence ?? row.confidence,
        evidence,
        evidence_ref: patch.evidence ? (patch.evidence.ref ?? null) : row.evidence_ref,
        observed_at: patch.observed_at
          ? new Date(patch.observed_at)
          : patch.evidence?.observed_at
            ? new Date(patch.evidence.observed_at)
            : row.observed_at,
      };
      const unchanged =
        next.confidence === row.confidence &&
        JSON.stringify(next.evidence) === JSON.stringify(row.evidence) &&
        next.observed_at?.getTime() === row.observed_at?.getTime();
      if (unchanged) return { status: 200, body: toRelationship(row) };

      const updated = await tx.query<RelationshipRow>(
        `UPDATE relationships SET confidence = $2, evidence = $3, evidence_ref = $4, observed_at = $5,
           version = version + 1, updated_at = $6
         WHERE id = $1 RETURNING *`,
        [id, next.confidence, JSON.stringify(next.evidence), next.evidence_ref, next.observed_at, this.clock.now()],
      );
      return { status: 200, body: toRelationship(updated.rows[0]!) };
    });
  }

  // Both CIs must exist. At least one must belong to a source bound to the caller; that source
  // becomes the edge's source (the from-side first).
  private async edgeSource(tx: PoolClient, principal: Principal, fromId: string, toId: string): Promise<string> {
    const { rows } = await tx.query<{ id: string; data_source_id: string | null }>(
      'SELECT id, data_source_id FROM cis WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL',
      [[fromId, toId]],
    );
    const byId = new Map(rows.map((row) => [row.id, row.data_source_id]));
    const missing = [
      ['/from_ci_id', fromId],
      ['/to_ci_id', toId],
    ].filter(([, id]) => !byId.has(id!.toLowerCase()));
    if (missing.length > 0) {
      throw schemaValidationFailed(
        missing.map(([field]) => ({ field, code: 'CI_NOT_FOUND', detail: 'No such CI' })),
        'Both CIs must exist',
      );
    }
    const source = [byId.get(fromId.toLowerCase()), byId.get(toId.toLowerCase())].find(
      (id): id is string => id !== null && id !== undefined && principal.sourceIds.includes(id),
    );
    if (!source) {
      throw new ProblemError(403, 'SOURCE_MISMATCH', 'Credential is not bound to this source', {
        detail: 'Neither CI belongs to a source bound to the API key',
      });
    }
    return source;
  }
}
