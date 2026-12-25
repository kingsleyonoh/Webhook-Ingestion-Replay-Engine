/**
 * Event archiver job — moves old events to events_archive table.
 * Section 7: runs every 24 hours.
 *
 * Runs inside a transaction:
 * 1. Copies events WHERE received_at < cutoff to events_archive (ON CONFLICT DO NOTHING)
 * 2. Deletes child deliveries referencing those archived old events (prevents FK 23503 crash)
 * 3. Deletes the archived events from events
 */

import postgres from "postgres";
import { logger } from "../lib/logger.js";

export interface ArchiveResult {
  archived: number;
}

/**
 * Run the event archiver. Standalone async function for testability.
 * @param databaseUrl — PostgreSQL connection string
 * @param archiveDays — events older than this many days are archived
 */
export async function runEventArchiver(
  databaseUrl: string,
  archiveDays: number
): Promise<ArchiveResult> {
  const sql = postgres(databaseUrl, { max: 2 });

  try {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - archiveDays);

    const archivedCount = await sql.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      // Step 1: Copy old events to archive (ON CONFLICT skip duplicates)
      const inserted = await q`
        INSERT INTO events_archive
          (id, tenant_id, source_id, idempotency_key, headers, payload, received_at, status, metadata)
        SELECT id, tenant_id, source_id, idempotency_key, headers, payload, received_at, status, metadata
        FROM events
        WHERE received_at < ${cutoff}
        ON CONFLICT (id) DO NOTHING
      `;

      const count = inserted.count;

      if (count > 0) {
        // Step 2: Remove child delivery records referencing the archived events
        // BEFORE deleting from events to satisfy deliveries_event_id_events_id_fk.
        await q`
          DELETE FROM deliveries
          WHERE event_id IN (
            SELECT e.id FROM events e
            INNER JOIN events_archive a ON a.id = e.id
            WHERE e.received_at < ${cutoff}
          )
        `;

        // Step 3: Delete archived events from active events table
        await q`
          DELETE FROM events
          WHERE received_at < ${cutoff}
            AND id IN (SELECT id FROM events_archive)
        `;
      }

      return count;
    });

    logger.info(
      { archived: archivedCount, archiveDays, module: "event-archiver" },
      "Event archiver completed"
    );

    return { archived: archivedCount };
  } finally {
    await sql.end();
  }
}
