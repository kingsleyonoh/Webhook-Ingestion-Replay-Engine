/**
 * Destination management routes — add, update, and remove delivery destinations.
 * POST   /api/sources/:id/destinations          — add destination
 * PATCH  /api/sources/:id/destinations/:destId  — update destination (CD-02)
 * DELETE /api/sources/:id/destinations/:destId  — remove destination
 *
 * Auth: API key required (X-API-Key header)
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import fp from "fastify-plugin";
import { z } from "zod";
import { eq, and } from "drizzle-orm";
import { createSqlClient, createDb } from "../db/client.js";
import type { Database, SqlClient } from "../db/client.js";
import { sources, destinations } from "../db/schema.js";
import { authPlugin } from "./middleware/auth.js";
import { RATE_LIMITS } from "./middleware/rate-limit.js";
import {
  ValidationError,
  SourceNotFoundError,
  DestinationNotFoundError,
} from "../lib/errors.js";
import { validateDestinationUrl } from "../lib/url-validator.js";
import { uuidParamSchema } from "./schemas/common.js";

/** Source + destination path params */
const sourceDestParamSchema = z.object({
  id: z.string().uuid("Source ID must be a valid UUID"),
  destId: z.string().uuid("Destination ID must be a valid UUID"),
});

const allowedMethodSchema = z
  .string()
  .trim()
  .toUpperCase()
  .pipe(z.enum(["POST", "PUT", "PATCH"]));

/** Request body schema for destination creation */
const createDestinationBodySchema = z.object({
  url: z.string().trim().min(1, "url must not be empty"),
  method: allowedMethodSchema.optional().default("POST"),
  headers: z.record(z.string(), z.string()).optional(),
  timeout_ms: z.number().int().positive().max(30_000).optional(),
  max_retries: z.number().int().min(0).max(10).optional(),
  backoff_base_ms: z.number().int().positive().max(60_000).optional(),
});

/** Request body schema for destination partial update (PATCH) */
const updateDestinationBodySchema = z
  .object({
    url: z.string().trim().min(1, "url must not be empty").optional(),
    method: allowedMethodSchema.optional(),
    headers: z.record(z.string(), z.string()).optional(),
    timeout_ms: z.number().int().positive().max(30_000).optional(),
    max_retries: z.number().int().min(0).max(10).optional(),
    backoff_base_ms: z.number().int().positive().max(60_000).optional(),
    enabled: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.url !== undefined ||
      data.method !== undefined ||
      data.headers !== undefined ||
      data.timeout_ms !== undefined ||
      data.max_retries !== undefined ||
      data.backoff_base_ms !== undefined ||
      data.enabled !== undefined,
    { message: "At least one updatable field is required" }
  );

async function destinationRoutes(app: FastifyInstance): Promise<void> {
  const databaseUrl = process.env["DATABASE_URL"];
  if (!databaseUrl) {
    throw new Error("DATABASE_URL not set — destination routes require DB");
  }

  const sqlClient: SqlClient = createSqlClient(databaseUrl, { max: 3 });
  const db: Database = createDb(sqlClient);

  app.addHook("onClose", async () => {
    await sqlClient.end();
  });

  await app.register(async (instance) => {
    await instance.register(authPlugin);

    instance.post(
      "/api/sources/:id/destinations",
      { config: { rateLimit: RATE_LIMITS.destinationsCreate } },
      async (request, reply) => {
        return handleCreateDestination(db, request, reply);
      }
    );

    instance.patch(
      "/api/sources/:id/destinations/:destId",
      { config: { rateLimit: RATE_LIMITS.sourcesUpdate } },
      async (request, reply) => {
        return handleUpdateDestination(db, request, reply);
      }
    );

    instance.delete(
      "/api/sources/:id/destinations/:destId",
      { config: { rateLimit: RATE_LIMITS.sourcesUpdate } },
      async (request, reply) => {
        return handleDeleteDestination(db, request, reply);
      }
    );
  });
}

export default fp(destinationRoutes, {
  name: "destination-routes",
});

/* ────── Handlers ────── */

async function handleCreateDestination(
  db: Database,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<unknown> {
  const paramParse = uuidParamSchema.safeParse(request.params);
  if (!paramParse.success) {
    throw new ValidationError("Invalid source ID", [
      "id must be a valid UUID",
    ]);
  }

  const { id: sourceId } = paramParse.data;
  const tenantId = request.tenantId;

  const bodyParse = createDestinationBodySchema.safeParse(request.body);
  if (!bodyParse.success) {
    const details = bodyParse.error.issues.map((e) => e.message);
    throw new ValidationError("Invalid destination creation request", details);
  }

  // SSRF protection: validate destination URL before persisting
  validateDestinationUrl(bodyParse.data.url);

  // Verify source exists and belongs to tenant
  const sourceCheck = await db
    .select({ id: sources.id })
    .from(sources)
    .where(and(eq(sources.id, sourceId), eq(sources.tenantId, tenantId)))
    .limit(1);

  if (sourceCheck.length === 0) {
    throw new SourceNotFoundError(sourceId);
  }

  const { url, method, headers, timeout_ms, max_retries, backoff_base_ms } =
    bodyParse.data;

  const result = await db
    .insert(destinations)
    .values({
      tenantId,
      sourceId,
      url,
      method: method ?? "POST",
      headers: headers ?? {},
      timeoutMs: timeout_ms ?? 10000,
      maxRetries: max_retries ?? 5,
      backoffBaseMs: backoff_base_ms ?? 1000,
      enabled: true,
    })
    .returning({
      id: destinations.id,
      tenantId: destinations.tenantId,
      sourceId: destinations.sourceId,
      url: destinations.url,
      method: destinations.method,
      headers: destinations.headers,
      timeoutMs: destinations.timeoutMs,
      maxRetries: destinations.maxRetries,
      backoffBaseMs: destinations.backoffBaseMs,
      enabled: destinations.enabled,
      createdAt: destinations.createdAt,
    });

  const dest = result[0]!;

  return reply.status(201).send({
    destination: {
      id: dest.id,
      tenant_id: dest.tenantId,
      source_id: dest.sourceId,
      url: dest.url,
      method: dest.method,
      headers: dest.headers,
      timeout_ms: dest.timeoutMs,
      max_retries: dest.maxRetries,
      backoff_base_ms: dest.backoffBaseMs,
      enabled: dest.enabled,
      created_at: dest.createdAt.toISOString(),
    },
  });
}

async function handleUpdateDestination(
  db: Database,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<unknown> {
  const paramParse = sourceDestParamSchema.safeParse(request.params);
  if (!paramParse.success) {
    const details = paramParse.error.issues.map((e) => e.message);
    throw new ValidationError("Invalid path parameters", details);
  }

  const { id: sourceId, destId } = paramParse.data;
  const tenantId = request.tenantId;

  const bodyParse = updateDestinationBodySchema.safeParse(request.body ?? {});
  if (!bodyParse.success) {
    const details = bodyParse.error.issues.map((e) => e.message);
    throw new ValidationError("Invalid destination update request", details);
  }

  const data = bodyParse.data;

  if (data.url !== undefined) {
    validateDestinationUrl(data.url);
  }

  const setClause: Record<string, unknown> = {
    updatedAt: new Date(),
  };
  if (data.url !== undefined) setClause.url = data.url;
  if (data.method !== undefined) setClause.method = data.method;
  if (data.headers !== undefined) setClause.headers = data.headers;
  if (data.timeout_ms !== undefined) setClause.timeoutMs = data.timeout_ms;
  if (data.max_retries !== undefined) setClause.maxRetries = data.max_retries;
  if (data.backoff_base_ms !== undefined)
    setClause.backoffBaseMs = data.backoff_base_ms;
  if (data.enabled !== undefined) setClause.enabled = data.enabled;

  const result = await db
    .update(destinations)
    .set(setClause)
    .where(
      and(
        eq(destinations.id, destId),
        eq(destinations.sourceId, sourceId),
        eq(destinations.tenantId, tenantId)
      )
    )
    .returning({
      id: destinations.id,
      tenantId: destinations.tenantId,
      sourceId: destinations.sourceId,
      url: destinations.url,
      method: destinations.method,
      headers: destinations.headers,
      timeoutMs: destinations.timeoutMs,
      maxRetries: destinations.maxRetries,
      backoffBaseMs: destinations.backoffBaseMs,
      enabled: destinations.enabled,
      createdAt: destinations.createdAt,
      updatedAt: destinations.updatedAt,
    });

  const dest = result[0];
  if (!dest) {
    throw new DestinationNotFoundError(destId);
  }

  return reply.status(200).send({
    destination: {
      id: dest.id,
      tenant_id: dest.tenantId,
      source_id: dest.sourceId,
      url: dest.url,
      method: dest.method,
      headers: dest.headers,
      timeout_ms: dest.timeoutMs,
      max_retries: dest.maxRetries,
      backoff_base_ms: dest.backoffBaseMs,
      enabled: dest.enabled,
      created_at: dest.createdAt.toISOString(),
      updated_at: dest.updatedAt.toISOString(),
    },
  });
}

async function handleDeleteDestination(
  db: Database,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<unknown> {
  const paramParse = sourceDestParamSchema.safeParse(request.params);
  if (!paramParse.success) {
    const details = paramParse.error.issues.map((e) => e.message);
    throw new ValidationError("Invalid path parameters", details);
  }

  const { id: sourceId, destId } = paramParse.data;
  const tenantId = request.tenantId;

  const result = await db
    .delete(destinations)
    .where(
      and(
        eq(destinations.id, destId),
        eq(destinations.sourceId, sourceId),
        eq(destinations.tenantId, tenantId)
      )
    )
    .returning({ id: destinations.id });

  if (result.length === 0) {
    throw new DestinationNotFoundError(destId);
  }

  return reply.status(204).send();
}
