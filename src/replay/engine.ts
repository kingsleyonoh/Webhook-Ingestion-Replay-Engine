/**
 * Replay engine — batch event re-processing.
 * Section 5.3: query matching events, enqueue deliver jobs
 * for active destinations, update progress counters.
 */

import { eq, and, ne, gte, lte, inArray } from "drizzle-orm";
import type { Queue } from "bullmq";
import type { Database } from "../db/client.js";
import type { DeliverJobData } from "../delivery/queue.js";
import {
  events,
  destinations,
  replayRequests,
} from "../db/schema.js";
import { logger } from "../lib/logger.js";

export interface ReplayOptions {
  tenantId: string;
  sourceId?: string;
  eventIds?: string[];
  fromTimestamp?: Date;
  toTimestamp?: Date;
}

export interface ReplayResult {
  replayRequestId: string;
  totalEvents: number;
  processed: number;
  failed: number;
}

/**
 * Execute a replay: query matching events, enqueue delivery jobs
 * for each active destination, update progress counters.
 *
 * Batches enqueue operations in groups of `batchSize` to avoid
 * Redis memory spikes (Section 5.3 edge case).
 */
export async function executeReplay(params: {
  db: Database;
  queue: Queue<DeliverJobData>;
  options: ReplayOptions;
  batchSize: number;
}): Promise<ReplayResult> {
  const { db, queue, options, batchSize } = params;
  const { tenantId, sourceId, eventIds, fromTimestamp, toTimestamp } = options;

  const replayLog = logger.child({ module: "replay-engine", tenantId });

  // Step 1: Insert replay_requests row with status 'pending'
  const [replayRequest] = await db
    .insert(replayRequests)
    .values({
      tenantId,
      sourceId: sourceId ?? null,
      eventIds: eventIds ?? null,
      fromTimestamp: fromTimestamp ?? null,
      toTimestamp: toTimestamp ?? null,
      status: "pending",
      totalEvents: 0,
      processed: 0,
      failed: 0,
    })
    .returning({ id: replayRequests.id });

  const replayRequestId = replayRequest!.id;

  // Step 2: Query matching events (tenant-scoped, exclude rejected failed-signature events)
  const conditions = [
    eq(events.tenantId, tenantId),
    ne(events.status, "rejected"),
  ];

  if (sourceId) {
    conditions.push(eq(events.sourceId, sourceId));
  }

  if (eventIds && eventIds.length > 0) {
    conditions.push(inArray(events.id, eventIds));
  }

  if (fromTimestamp) {
    conditions.push(gte(events.receivedAt, fromTimestamp));
  }

  if (toTimestamp) {
    conditions.push(lte(events.receivedAt, toTimestamp));
  }

  const matchingEvents = await db
    .select({ id: events.id, sourceId: events.sourceId })
    .from(events)
    .where(and(...conditions));

  const totalEvents = matchingEvents.length;

  // Update total_events count and status to processing
  await db
    .update(replayRequests)
    .set({ totalEvents, status: "processing" })
    .where(eq(replayRequests.id, replayRequestId));

  if (totalEvents === 0) {
    // No events to replay — mark completed immediately
    await db
      .update(replayRequests)
      .set({ status: "completed", completedAt: new Date() })
      .where(eq(replayRequests.id, replayRequestId));

    replayLog.info({ replayRequestId }, "Replay completed with 0 events");

    return { replayRequestId, totalEvents: 0, processed: 0, failed: 0 };
  }

  // Step 4: Process in batches of batchSize, prefetching active destinations per
  // unique source_id and batching Redis addBulk + DB event status updates to avoid N+1.
  const destCacheBySource = new Map<string, { id: string }[]>();
  let processed = 0;
  let failed = 0;

  for (let i = 0; i < matchingEvents.length; i += batchSize) {
    const batch = matchingEvents.slice(i, i + batchSize);

    // Prefetch active destinations for any uncached sourceIds in this batch
    const missingSourceIds = new Set<string>();
    for (const event of batch) {
      if (event.sourceId && !destCacheBySource.has(event.sourceId)) {
        missingSourceIds.add(event.sourceId);
      }
    }

    if (missingSourceIds.size > 0) {
      const sourceIdList = [...missingSourceIds];
      const destRows = await db
        .select({ id: destinations.id, sourceId: destinations.sourceId })
        .from(destinations)
        .where(
          and(
            eq(destinations.tenantId, tenantId),
            inArray(destinations.sourceId, sourceIdList),
            eq(destinations.enabled, true)
          )
        );

      for (const sid of sourceIdList) {
        destCacheBySource.set(sid, []);
      }
      for (const row of destRows) {
        if (row.sourceId) {
          destCacheBySource.get(row.sourceId)?.push({ id: row.id });
        }
      }
    }

    const batchJobs: { name: "deliver"; data: DeliverJobData }[] = [];
    const batchEvents: typeof batch = [];
    const batchEventIds: string[] = [];

    for (const event of batch) {
      if (!event.sourceId) {
        replayLog.error(
          { eventId: event.id, replayRequestId },
          "Failed to replay event: missing sourceId"
        );
        failed++;
        continue;
      }

      const activeDestinations = destCacheBySource.get(event.sourceId) ?? [];
      for (const dest of activeDestinations) {
        batchJobs.push({
          name: "deliver",
          data: {
            eventId: event.id,
            destinationId: dest.id,
            tenantId,
          },
        });
      }
      batchEvents.push(event);
      batchEventIds.push(event.id);
    }

    if (batchEventIds.length > 0) {
      try {
        if (batchJobs.length > 0) {
          await queue.addBulk(batchJobs);
        }

        await db
          .update(events)
          .set({ status: "replayed" })
          .where(
            and(
              eq(events.tenantId, tenantId),
              inArray(events.id, batchEventIds)
            )
          );

        processed += batchEventIds.length;
      } catch (err) {
        replayLog.error(
          { err, replayRequestId, batchSize: batchEventIds.length },
          "Batch replay failed — falling back to per-event replay"
        );

        for (const event of batchEvents) {
          try {
            const activeDestinations = destCacheBySource.get(event.sourceId!) ?? [];
            if (activeDestinations.length > 0) {
              await queue.addBulk(
                activeDestinations.map((dest) => ({
                  name: "deliver" as const,
                  data: {
                    eventId: event.id,
                    destinationId: dest.id,
                    tenantId,
                  },
                }))
              );
            }
            await db
              .update(events)
              .set({ status: "replayed" })
              .where(and(eq(events.tenantId, tenantId), eq(events.id, event.id)));
            processed++;
          } catch (itemErr) {
            replayLog.error(
              { err: itemErr, eventId: event.id, replayRequestId },
              "Failed to replay event"
            );
            failed++;
          }
        }
      }
    }

    // Update progress counters after each batch
    await db
      .update(replayRequests)
      .set({ processed, failed })
      .where(eq(replayRequests.id, replayRequestId));
  }

  // Step 5: Mark completed
  await db
    .update(replayRequests)
    .set({
      processed,
      failed,
      status: "completed",
      completedAt: new Date(),
    })
    .where(eq(replayRequests.id, replayRequestId));

  replayLog.info(
    { replayRequestId, totalEvents, processed, failed },
    "Replay completed"
  );

  return { replayRequestId, totalEvents, processed, failed };
}
