/**
 * Tenant-scoped Redis-backed source config cache for the ingestion pipeline.
 *
 * Cache key (tenant-scoped): source:config:{tenantId}:{slug}
 * Slug-to-tenant lookup index: source:slug:{slug} -> tenantId (owner-checked on invalidation)
 * TTL: 60 seconds
 * Invalidated on source update (PUT /api/sources/:id) strictly for the owning tenant.
 */

import type { Redis } from "ioredis";
import { logger } from "../lib/logger.js";

export interface CachedSourceConfig {
  id: string;
  tenantId: string;
  slug: string;
  signatureHeader: string | null;
  signatureAlgo: string | null;
  signingSecret: string | null;
  enabled: boolean;
}

/** Cache TTL in seconds */
export const CACHE_TTL = 60;

/** Redis key prefix for tenant-scoped source config */
export const CACHE_PREFIX = "source:config:";

/** Redis key prefix for slug -> owning tenantId lookup */
export const SLUG_TENANT_PREFIX = "source:slug:";

const cacheLogger = logger.child({ module: "source-cache" });

export function buildSourceCacheKey(tenantId: string, slug: string): string {
  return `${CACHE_PREFIX}${tenantId}:${slug}`;
}

export function buildSlugTenantKey(slug: string): string {
  return `${SLUG_TENANT_PREFIX}${slug}`;
}

/**
 * Retrieve a cached source config scoped by tenantId and slug.
 * Returns null on cache miss or tenant mismatch.
 */
export async function getCachedSource(
  redis: Redis,
  tenantId: string,
  slug: string
): Promise<CachedSourceConfig | null> {
  const key = buildSourceCacheKey(tenantId, slug);
  const raw = await redis.get(key);

  if (raw === null) {
    cacheLogger.debug({ tenantId, slug }, "Source config cache miss");
    return null;
  }

  const parsed = JSON.parse(raw) as CachedSourceConfig;
  if (parsed.tenantId !== tenantId) {
    cacheLogger.warn(
      { expectedTenantId: tenantId, actualTenantId: parsed.tenantId, slug },
      "Source config cache tenant mismatch — ignoring"
    );
    return null;
  }

  cacheLogger.debug({ tenantId, slug }, "Source config cache hit");
  return parsed;
}

/**
 * Resolve a globally unique slug to its cached source config via the
 * slug->tenantId index and the tenant-scoped config entry.
 */
export async function getCachedSourceBySlug(
  redis: Redis,
  slug: string
): Promise<CachedSourceConfig | null> {
  const tenantId = await redis.get(buildSlugTenantKey(slug));
  if (!tenantId) {
    return null;
  }
  return getCachedSource(redis, tenantId, slug);
}

/**
 * Store a source config in Redis under the tenant-scoped key with TTL,
 * plus the slug->tenantId index for single-slug ingestion routes.
 */
export async function setCachedSource(
  redis: Redis,
  tenantId: string,
  slug: string,
  config: CachedSourceConfig
): Promise<void> {
  const key = buildSourceCacheKey(tenantId, slug);
  const slugKey = buildSlugTenantKey(slug);
  const pipeline = redis.pipeline();
  pipeline.set(key, JSON.stringify(config), "EX", CACHE_TTL);
  pipeline.set(slugKey, tenantId, "EX", CACHE_TTL);
  const results = await pipeline.exec();
  if (results === null) {
    throw new Error(
      "Redis pipeline execution returned null while caching source config"
    );
  }
  for (const [err] of results) {
    if (err) {
      throw err;
    }
  }
  cacheLogger.debug({ tenantId, slug }, "Source config cached");
}

/**
 * Remove a cached source config strictly for the owning tenant.
 * Only deletes the slug->tenantId index if it belongs to `tenantId`,
 * preventing one tenant from evicting another tenant's cache entry.
 */
export async function invalidateCachedSource(
  redis: Redis,
  tenantId: string,
  slug: string
): Promise<void> {
  const key = buildSourceCacheKey(tenantId, slug);
  const slugKey = buildSlugTenantKey(slug);

  await redis.del(key);

  const indexedTenant = await redis.get(slugKey);
  if (indexedTenant === tenantId) {
    await redis.del(slugKey);
  }

  cacheLogger.debug({ tenantId, slug }, "Source config cache invalidated");
}
