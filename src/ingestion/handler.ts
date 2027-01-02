/**
 * Webhook ingestion handler — Fastify plugin.
 * POST /webhooks/:sourceSlug
 * POST /webhooks/:tenantId/:sourceSlug
 *
 * Hardened ingestion pipeline:
 * - Attaches dedicated RATE_LIMITS.webhookIngestion (1000/min).
 * - Tenant-scoped Redis source cache + slug ambiguity fail-closed guard.
 * - Fail-closed signature verification when signature_algo !== 'none'.
 * - Rejected webhooks persist with `rejected:` idempotency prefix + ON CONFLICT DO NOTHING
 *   so forged traffic cannot crash ingestion (500) or poison legitimate idempotency keys.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import fp from "fastify-plugin";
import { eq, and } from "drizzle-orm";
import { Redis } from "ioredis";
import { createSqlClient, createDb } from "../db/client.js";
import type { Database, SqlClient } from "../db/client.js";
import { sources, events, destinations } from "../db/schema.js";
import { verifySignature, extractTimestampFromHeader } from "./signature.js";
import { generateIdempotencyKey } from "./idempotency.js";
import {
  getCachedSource,
  getCachedSourceBySlug,
  setCachedSource,
} from "./source-cache.js";
import type { CachedSourceConfig } from "./source-cache.js";
import { createDeliveryQueue } from "../delivery/queue.js";
import type { DeliverJobData } from "../delivery/queue.js";
import { RATE_LIMITS } from "../api/middleware/rate-limit.js";
import {
  SourceNotFoundError,
  SignatureInvalidError,
  PayloadTooLargeError,
  QueueOverloadError,
} from "../lib/errors.js";
import { loadConfig } from "../config.js";
import { logger } from "../lib/logger.js";
import { decrypt, getEncryptionKey } from "../lib/crypto.js";
import { sanitizeHeaders } from "./header-sanitizer.js";
import type { Queue } from "bullmq";

/** Maximum queue depth before rejecting incoming webhooks (Section 10b) */
const BACKPRESSURE_MAX_QUEUE_DEPTH = 10_000;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface WebhookParams {
  sourceSlug: string;
  tenantId?: string;
}

interface ActiveDestination {
  id: string;
}

function getMatchedDestinationIds(payload: unknown): Set<string> | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  const matchedDestinationIds = (payload as Record<string, unknown>)[
    "_matched_destination_ids"
  ];

  if (
    !Array.isArray(matchedDestinationIds) ||
    matchedDestinationIds.length === 0 ||
    !matchedDestinationIds.every((id) => typeof id === "string")
  ) {
    return null;
  }

  return new Set(matchedDestinationIds);
}

function filterMatchedDestinations(
  activeDestinations: ActiveDestination[],
  payload: unknown
): ActiveDestination[] {
  const matchedDestinationIds = getMatchedDestinationIds(payload);
  if (!matchedDestinationIds) {
    return activeDestinations;
  }

  return activeDestinations.filter((dest) =>
    matchedDestinationIds.has(dest.id)
  );
}

async function resolveSource(
  db: Database,
  redis: Redis,
  sourceSlug: string,
  explicitTenantId?: string
): Promise<CachedSourceConfig> {
  if (explicitTenantId !== undefined) {
    if (!UUID_REGEX.test(explicitTenantId)) {
      throw new SourceNotFoundError(sourceSlug);
    }

    let cached = await getCachedSource(redis, explicitTenantId, sourceSlug);
    if (!cached) {
      const rows = await db
        .select({
          id: sources.id,
          tenantId: sources.tenantId,
          slug: sources.slug,
          signatureHeader: sources.signatureHeader,
          signatureAlgo: sources.signatureAlgo,
          signingSecret: sources.signingSecret,
          enabled: sources.enabled,
        })
        .from(sources)
        .where(
          and(
            eq(sources.tenantId, explicitTenantId),
            eq(sources.slug, sourceSlug)
          )
        )
        .limit(1);

      const dbSource = rows[0];
      if (!dbSource || !dbSource.enabled) {
        throw new SourceNotFoundError(sourceSlug);
      }

      cached = {
        id: dbSource.id,
        tenantId: dbSource.tenantId,
        slug: dbSource.slug,
        signatureHeader: dbSource.signatureHeader,
        signatureAlgo: dbSource.signatureAlgo,
        signingSecret: dbSource.signingSecret,
        enabled: dbSource.enabled,
      };
      await setCachedSource(redis, cached.tenantId, sourceSlug, cached);
    }

    if (!cached.enabled) {
      throw new SourceNotFoundError(sourceSlug);
    }
    return cached;
  }

  // Single-slug route: resolve via tenant-scoped cache, or DB with ambiguity guard
  let source = await getCachedSourceBySlug(redis, sourceSlug);

  if (!source) {
    const sourceResult = await db
      .select({
        id: sources.id,
        tenantId: sources.tenantId,
        slug: sources.slug,
        signatureHeader: sources.signatureHeader,
        signatureAlgo: sources.signatureAlgo,
        signingSecret: sources.signingSecret,
        enabled: sources.enabled,
      })
      .from(sources)
      .where(eq(sources.slug, sourceSlug))
      .limit(2);

    // Fail closed if legacy data ever contains duplicate slugs across tenants
    if (sourceResult.length > 1) {
      logger.error(
        { sourceSlug, matchCount: sourceResult.length },
        "Ambiguous webhook slug matched multiple tenants — refusing delivery"
      );
      throw new SourceNotFoundError(sourceSlug);
    }

    const dbSource = sourceResult[0];
    if (!dbSource || !dbSource.enabled) {
      throw new SourceNotFoundError(sourceSlug);
    }

    source = {
      id: dbSource.id,
      tenantId: dbSource.tenantId,
      slug: dbSource.slug,
      signatureHeader: dbSource.signatureHeader,
      signatureAlgo: dbSource.signatureAlgo,
      signingSecret: dbSource.signingSecret,
      enabled: dbSource.enabled,
    };
    await setCachedSource(redis, source.tenantId, sourceSlug, source);
  }

  if (!source.enabled) {
    throw new SourceNotFoundError(sourceSlug);
  }

  return source;
}

async function ingestionHandler(app: FastifyInstance): Promise<void> {
  const config = loadConfig();
  const databaseUrl = config.databaseUrl;

  const sqlClient: SqlClient = createSqlClient(databaseUrl, { max: 5 });
  const db: Database = createDb(sqlClient);

  // Create Redis client for source config cache
  const redis = new Redis(config.redisUrl);

  // Create delivery queue for fan-out
  const deliverQueue: Queue<DeliverJobData> = createDeliveryQueue(
    config.redisUrl
  );

  // Clean up DB connection + queue + Redis on server close
  app.addHook("onClose", async () => {
    await deliverQueue.close();
    await redis.quit();
    await sqlClient.end();
  });

  const handleWebhookPost = async (
    request: FastifyRequest<{ Params: WebhookParams }>,
    reply: FastifyReply
  ) => {
    const { sourceSlug, tenantId: explicitTenantId } = request.params;
    const reqLogger = logger.child({
      requestId: request.id as string,
      sourceSlug,
    });

    // Step 2: Get raw body buffer for signature verification (preserve 0-byte Buffer)
    const rawBody = Buffer.isBuffer(request.rawBody)
      ? request.rawBody
      : Buffer.from(
          typeof request.body === "string"
            ? request.body
            : JSON.stringify(request.body ?? {})
        );

    // Step 3: Check payload size before any processing
    if (rawBody.length > config.maxPayloadBytes) {
      throw new PayloadTooLargeError(rawBody.length, config.maxPayloadBytes);
    }

    // Step 3b: Backpressure check — reject if queue is overloaded (Section 10b)
    const jobCounts = await deliverQueue.getJobCounts("waiting", "active");
    const queueDepth = (jobCounts.waiting ?? 0) + (jobCounts.active ?? 0);
    if (queueDepth > BACKPRESSURE_MAX_QUEUE_DEPTH) {
      reqLogger.warn(
        { queueDepth, maxDepth: BACKPRESSURE_MAX_QUEUE_DEPTH },
        "Queue backpressure — rejecting webhook"
      );
      throw new QueueOverloadError(queueDepth, BACKPRESSURE_MAX_QUEUE_DEPTH);
    }

    // Step 1: Look up source by (tenantId?, slug) — cache first, then DB
    const source = await resolveSource(db, redis, sourceSlug, explicitTenantId);

    // Step 4: Verify signature if configured (fail closed if algo !== "none")
    const algo = (source.signatureAlgo ?? "none") as
      | "hmac-sha256"
      | "hmac-sha1"
      | "rsa-sha256"
      | "none";

    if (algo !== "none") {
      let isValid = false;

      if (source.signatureHeader && source.signingSecret) {
        // Decrypt the signing secret (stored encrypted at rest)
        let plainSecret: string;
        try {
          const encKey = getEncryptionKey();
          plainSecret = decrypt(source.signingSecret, encKey);
        } catch {
          // If decryption fails, treat as plaintext (migration compatibility)
          plainSecret = source.signingSecret;
        }

        const sigHeaderValue =
          (request.headers[
            source.signatureHeader.toLowerCase()
          ] as string) ?? "";

        const timestampMs = extractTimestampFromHeader(sigHeaderValue);

        isValid = verifySignature({
          rawBody,
          signatureHeader: sigHeaderValue,
          signingSecret: plainSecret,
          algorithm: algo,
          timestampMs,
          toleranceMs: config.signatureToleranceMs,
        });
      }

      if (!isValid) {
        reqLogger.warn("Webhook signature verification failed");

        const baseIdempotencyKey = generateIdempotencyKey({
          headers: request.headers as Record<string, string>,
          rawBody,
        });

        const sanitizedRejectedHeaders = sanitizeHeaders(
          request.headers as Record<string, unknown>
        );
        const safePayload =
          Buffer.isBuffer(request.body)
            ? { raw_base64: request.body.toString("base64") }
            : ((request.body as Record<string, unknown>) ?? {});

        // Namespace rejected idempotency keys and ignore duplicates so unauthenticated
        // callers cannot crash ingestion (500) or poison legitimate idempotency keys.
        await db
          .insert(events)
          .values({
            tenantId: source.tenantId,
            sourceId: source.id,
            idempotencyKey: `rejected:${baseIdempotencyKey}`,
            headers: sanitizedRejectedHeaders,
            payload: safePayload,
            status: "rejected",
          })
          .onConflictDoNothing({
            target: [events.tenantId, events.sourceId, events.idempotencyKey],
          });

        throw new SignatureInvalidError();
      }
    }

    // Step 5: Generate idempotency key
    const idempotencyKey = generateIdempotencyKey({
      headers: request.headers as Record<string, string>,
      rawBody,
    });

    // Step 5b: Sanitize headers before persistence
    const sanitizedHeaders = sanitizeHeaders(
      request.headers as Record<string, unknown>
    );

    const safePayload = Buffer.isBuffer(request.body)
      ? { raw_base64: request.body.toString("base64") }
      : ((request.body as Record<string, unknown>) ?? {});

    // Freeze the intended destinations with the event before any worker runs.
    const activeDestinations = await db
      .select({ id: destinations.id })
      .from(destinations)
      .where(
        and(
          eq(destinations.sourceId, source.id),
          eq(destinations.tenantId, source.tenantId),
          eq(destinations.enabled, true)
        )
      );

    const deliveryDestinations = filterMatchedDestinations(
      activeDestinations,
      request.body
    );

    // Step 6: Persist event with idempotency check
    const insertResult = await db
      .insert(events)
      .values({
        tenantId: source.tenantId,
        sourceId: source.id,
        idempotencyKey,
        headers: sanitizedHeaders,
        payload: safePayload,
        status: deliveryDestinations.length ? "pending" : "no_destinations",
        metadata: { delivery_destinations: deliveryDestinations.map((d) => d.id) },
      })
      .onConflictDoNothing({
        target: [events.tenantId, events.sourceId, events.idempotencyKey],
      })
      .returning({ id: events.id });

    // If no rows returned, the event already exists (duplicate)
    if (insertResult.length === 0) {
      reqLogger.info({ idempotencyKey }, "Duplicate event — already processed");
      return reply.send({
        eventId: null,
        status: "duplicate",
        message: "Event already processed",
      });
    }

    const eventId = insertResult[0]!.id;

    // Step 8: Enqueue delivery jobs for each selected active destination (single bulk RTT when >1)
    if (deliveryDestinations.length === 1) {
      await deliverQueue.add("deliver", {
        eventId,
        destinationId: deliveryDestinations[0]!.id,
        tenantId: source.tenantId,
      });

      reqLogger.info(
        {
          eventId,
          destinationCount: 1,
        },
        "Delivery jobs enqueued"
      );
    } else if (deliveryDestinations.length > 1) {
      await deliverQueue.addBulk(
        deliveryDestinations.map((dest) => ({
          name: "deliver" as const,
          data: {
            eventId,
            destinationId: dest.id,
            tenantId: source.tenantId,
          },
        }))
      );

      reqLogger.info(
        {
          eventId,
          destinationCount: deliveryDestinations.length,
        },
        "Delivery jobs enqueued"
      );
    } else {
      reqLogger.info(
        { eventId },
        "No active destinations — event persisted for audit trail"
      );
    }

    // Step 9: Return 200 immediately
    return reply.send({
      eventId,
      status: "accepted",
    });
  };

  app.post<{ Params: WebhookParams }>(
    "/webhooks/:sourceSlug",
    { config: { rateLimit: RATE_LIMITS.webhookIngestion } },
    handleWebhookPost
  );

  app.post<{ Params: WebhookParams }>(
    "/webhooks/:tenantId/:sourceSlug",
    { config: { rateLimit: RATE_LIMITS.webhookIngestion } },
    handleWebhookPost
  );
}

export const ingestionPlugin = fp(ingestionHandler, {
  name: "ingestion-handler",
});
