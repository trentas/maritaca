import { sql } from 'drizzle-orm'
import type { DbClient } from '../db/client.js'

/**
 * Delete sensitive messages older than the retention period, with their
 * attempts and events (cascade). Even redacted, they tell who was contacted and when.
 *
 * A message scheduled for later only counts from its scheduled time, so one
 * that is still to be sent is never deleted.
 *
 * @returns Number of deleted messages
 */
export async function deleteOldSensitiveMessages(
  db: DbClient,
  retentionDays: number,
  batchSize: number = 1000,
): Promise<number> {
  // A wrong value here deletes data: refuse it instead of guessing
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    throw new Error('retentionDays must be a positive integer')
  }
  let total = 0
  for (;;) {
    // Small batches keep locks short on a table that is also being written
    const deleted = await db.execute(sql`
      DELETE FROM messages WHERE id IN (
        SELECT id FROM messages
        WHERE envelope->>'sensitive' = 'true'
          AND created_at < now() - make_interval(days => ${retentionDays}::int)
          AND coalesce((envelope->>'scheduleAt')::timestamptz, '-infinity') < now() - make_interval(days => ${retentionDays}::int)
        LIMIT ${batchSize}::int
      ) RETURNING id
    `)
    total += deleted.length
    if (deleted.length < batchSize) return total
  }
}
