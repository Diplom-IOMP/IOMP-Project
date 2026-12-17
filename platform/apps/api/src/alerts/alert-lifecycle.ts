import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { opensAlert } from '../contract/contract';

// Alert lifecycle (contract iomp-v1 Alert, platform spec FR-ALERTING-001, FR-CORRELATION-001/007).
// Runs inside the ingest transaction for every accepted event. The ingest transaction holds the
// source row lock, and the fingerprint includes the source, so events of one condition are
// applied one at a time.

export const ALERT_SCOPE = 'default';

export interface AlertInput {
  eventId: string;
  sourceId: string;
  eventType: string;
  severity: string;
  status: string;
  title: string;
  sourceObjectId: string | null;
  conditionId: string | null;
  fingerprint: string;
  occurredAt: Date;
  sequence: number | null;
  now: Date;
}

interface Point {
  at: Date;
  sequence: number | null;
}

// "a is newer than b": by source_sequence when both have one, otherwise by event time.
// Equal is not newer, so a tie never closes or reopens anything.
export function isNewer(a: Point, b: Point): boolean {
  if (a.sequence !== null && b.sequence !== null) return a.sequence > b.sequence;
  return a.at.getTime() > b.at.getTime();
}

interface CycleRow {
  id: string;
  cycle: number;
  status: 'Active' | 'Cleared';
  last_seen_at: Date;
  last_sequence: string | null;
  cleared_at: Date | null;
  recovery_sequence: string | null;
  ci_id: string | null;
}

const toNumber = (value: string | null): number | null => (value === null ? null : Number(value));

export async function applyEventToAlerts(tx: PoolClient, input: AlertInput): Promise<void> {
  if (!opensAlert(input.eventType)) return;
  if (input.status !== 'Active' && input.status !== 'Cleared') return;

  // The latest cycle of this condition: the active one if any, otherwise the last cleared one.
  const { rows } = await tx.query<CycleRow>(
    `SELECT id, cycle, status, last_seen_at, last_sequence, cleared_at, recovery_sequence, ci_id
       FROM alerts WHERE scope = $1 AND fingerprint = $2
      ORDER BY cycle DESC LIMIT 1`,
    [ALERT_SCOPE, input.fingerprint],
  );
  const latest = rows[0];
  const event: Point = { at: input.occurredAt, sequence: input.sequence };

  if (input.status === 'Cleared') {
    if (!latest || latest.status !== 'Active') return;
    if (!isNewer(event, { at: latest.last_seen_at, sequence: toNumber(latest.last_sequence) })) return;
    await tx.query(
      `UPDATE alerts SET status = 'Cleared', recovery_event_id = $2, cleared_at = $3, recovery_sequence = $4,
         version = version + 1, updated_at = $5
       WHERE id = $1`,
      [latest.id, input.eventId, input.occurredAt, input.sequence, input.now],
    );
    return;
  }

  if (latest?.status === 'Active') {
    const newest = isNewer(event, { at: latest.last_seen_at, sequence: toNumber(latest.last_sequence) });
    const ciId = latest.ci_id ?? (await findCi(tx, input));
    await tx.query(
      `UPDATE alerts SET event_count = event_count + 1, ci_id = $3,
         severity = CASE WHEN $2 THEN $4 ELSE severity END,
         title = CASE WHEN $2 THEN $5 ELSE title END,
         last_seen_at = CASE WHEN $2 THEN $6 ELSE last_seen_at END,
         last_sequence = CASE WHEN $2 THEN $7 ELSE last_sequence END,
         last_event_id = CASE WHEN $2 THEN $8 ELSE last_event_id END,
         version = version + 1, updated_at = $9
       WHERE id = $1`,
      [latest.id, newest, ciId, input.severity, input.title, input.occurredAt, input.sequence, input.eventId, input.now],
    );
    return;
  }

  // A late opening that is not newer than the recovery of the last cycle does not reopen it.
  if (latest?.cleared_at && !isNewer(event, { at: latest.cleared_at, sequence: toNumber(latest.recovery_sequence) })) {
    return;
  }
  await tx.query(
    `INSERT INTO alerts (id, scope, fingerprint, cycle, status, severity, event_type, title, source_id,
       source_object_id, condition_id, ci_id, first_seen_at, last_seen_at, last_sequence, event_count,
       opening_event_id, last_event_id, version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'Active', $5, $6, $7, $8, $9, $10, $11, $12, $12, $13, 1, $14, $14, 1, $15, $15)`,
    [
      randomUUID(),
      ALERT_SCOPE,
      input.fingerprint,
      (latest?.cycle ?? 0) + 1,
      input.severity,
      input.eventType,
      input.title,
      input.sourceId,
      input.sourceObjectId,
      input.conditionId,
      await findCi(tx, input),
      input.occurredAt,
      input.sequence,
      input.eventId,
      input.now,
    ],
  );
}

async function findCi(tx: PoolClient, input: AlertInput): Promise<string | null> {
  if (input.sourceObjectId === null) return null;
  const { rows } = await tx.query<{ id: string }>(
    'SELECT id FROM cis WHERE data_source_id = $1 AND source_object_id = $2 AND deleted_at IS NULL',
    [input.sourceId, input.sourceObjectId],
  );
  return rows[0]?.id ?? null;
}
