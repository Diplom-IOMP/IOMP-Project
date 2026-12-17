import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Database } from '../db/database';
import { ProblemError, schemaValidationFailed } from './problem';

// Idempotency-Key for POST (platform spec 8.1, ADR-PL-002): scoped by principal + method + path,
// TTL 7 days. Only successful responses are stored, so a retry after an error runs again.

const IDEMPOTENCY_KEY = /^[\x21-\x7E]{16,128}$/;
const TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface IdempotentScope {
  principalId: string;
  method: string;
  path: string;
  key: string;
}

export interface StoredResponse<T> {
  status: number;
  body: T;
}

export function requireIdempotencyKey(header: string | string[] | undefined): string {
  if (typeof header !== 'string' || !IDEMPOTENCY_KEY.test(header)) {
    throw schemaValidationFailed(
      [{ field: 'Idempotency-Key', code: header === undefined ? 'REQUIRED' : 'INVALID_FIELD' }],
      'Idempotency-Key must be 16-128 printable ASCII characters',
    );
  }
  return header;
}

export function requestHash(rawBody: Buffer | undefined, body: unknown): Buffer {
  return createHash('sha256')
    .update(rawBody ?? Buffer.from(JSON.stringify(body ?? null)))
    .digest();
}

// Runs `work` once per key: the same key and body returns the stored response, a different body
// returns 409 IDEMPOTENCY_CONFLICT. Requests with one key are serialized by an advisory lock.
export async function runIdempotent<T>(
  db: Database,
  now: () => Date,
  scope: IdempotentScope,
  hash: Buffer,
  work: (tx: PoolClient, at: Date) => Promise<StoredResponse<T>>,
): Promise<StoredResponse<T>> {
  return db.transaction(async (tx) => {
    const params = [scope.principalId, scope.method, scope.path, scope.key] as const;
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [params.join('\n')]);

    const at = now();
    const stored = await tx.query<{ request_sha256: Buffer; status_code: number; response_body: T }>(
      `SELECT request_sha256, status_code, response_body FROM idempotency_records
        WHERE principal_id = $1 AND method = $2 AND path = $3 AND key = $4 AND expires_at > $5`,
      [...params, at],
    );
    const previous = stored.rows[0];
    if (previous) {
      if (!previous.request_sha256.equals(hash)) {
        throw new ProblemError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key reused with a different body', {
          detail: 'The key was first used with a different payload hash',
        });
      }
      return { status: previous.status_code, body: previous.response_body };
    }

    const result = await work(tx, at);
    await tx.query(
      `INSERT INTO idempotency_records
         (principal_id, method, path, key, request_sha256, status_code, response_body, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (principal_id, method, path, key) DO UPDATE
         SET request_sha256 = EXCLUDED.request_sha256, status_code = EXCLUDED.status_code,
             response_body = EXCLUDED.response_body, created_at = EXCLUDED.created_at,
             expires_at = EXCLUDED.expires_at`,
      [...params, hash, result.status, JSON.stringify(result.body), at, new Date(at.getTime() + TTL_MS)],
    );
    return result;
  });
}
