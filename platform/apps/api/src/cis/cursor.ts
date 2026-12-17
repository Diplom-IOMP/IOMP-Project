import { createHash } from 'node:crypto';
import { ProblemError } from '../common/problem';

// Opaque keyset cursor for GET /api/v1/cis (contract: valid 15 minutes, 400 INVALID_CURSOR).
// It carries the sort, a hash of the filters and the sort key of the last row, so a cursor
// cannot be reused with other filters or another sort.

const TTL_MS = 15 * 60 * 1000;

interface CursorBody {
  s: string;
  f: string;
  k: string[];
  e: number;
}

export function filtersHash(filters: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(filters)).digest('base64url').slice(0, 22);
}

export function encodeCursor(sort: string, filters: string, key: string[], now: Date): string {
  const body: CursorBody = { s: sort, f: filters, k: key, e: now.getTime() + TTL_MS };
  return Buffer.from(JSON.stringify(body)).toString('base64url');
}

export function decodeCursor(cursor: string, sort: string, filters: string, keyLength: number, now: Date): string[] {
  let body: Partial<CursorBody>;
  try {
    body = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<CursorBody>;
  } catch {
    throw invalidCursor();
  }
  const valid =
    body !== null &&
    typeof body === 'object' &&
    body.s === sort &&
    body.f === filters &&
    typeof body.e === 'number' &&
    body.e > now.getTime() &&
    Array.isArray(body.k) &&
    body.k.length === keyLength &&
    body.k.every((value) => typeof value === 'string');
  if (!valid) throw invalidCursor();
  return body.k as string[];
}

function invalidCursor(): ProblemError {
  return new ProblemError(400, 'INVALID_CURSOR', 'Invalid cursor', {
    detail: 'The cursor is invalid, expired or was issued for other filters or another sort',
  });
}
