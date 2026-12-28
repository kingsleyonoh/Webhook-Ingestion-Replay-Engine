/**
 * Unit tests for tenant-scoped source config cache.
 * Tests cache get/set/invalidate operations and cross-tenant isolation against real Redis.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { setupTestRedis } from "../../helpers/redis.js";
import {
  getCachedSource,
  getCachedSourceBySlug,
  setCachedSource,
  invalidateCachedSource,
  buildSourceCacheKey,
  buildSlugTenantKey,
  CACHE_PREFIX,
  SLUG_TENANT_PREFIX,
  CACHE_TTL,
} from "../../../src/ingestion/source-cache.js";
import type { CachedSourceConfig } from "../../../src/ingestion/source-cache.js";

describe("Source config cache (unit)", () => {
  const redisHelper = setupTestRedis();

  const tenantA = "660e8400-e29b-41d4-a716-446655440001";
  const tenantB = "770e8400-e29b-41d4-a716-446655440002";

  const sampleConfig: CachedSourceConfig = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    tenantId: tenantA,
    slug: "stripe-webhooks",
    signatureHeader: "x-hub-signature-256",
    signatureAlgo: "hmac-sha256",
    signingSecret: "whsec_test_secret",
    enabled: true,
  };

  beforeEach(async () => {
    const keys = [
      ...(await redisHelper.redis.keys(`${CACHE_PREFIX}*`)),
      ...(await redisHelper.redis.keys(`${SLUG_TENANT_PREFIX}*`)),
    ];
    if (keys.length > 0) {
      await redisHelper.redis.del(...keys);
    }
  });

  it("should return null on cache miss", async () => {
    const result = await getCachedSource(redisHelper.redis, tenantA, "nonexistent-slug");
    expect(result).toBeNull();
  });

  it("should store config under tenant-scoped key and retrieve on cache hit", async () => {
    await setCachedSource(redisHelper.redis, tenantA, sampleConfig.slug, sampleConfig);

    // Tenant A gets a hit
    const result = await getCachedSource(redisHelper.redis, tenantA, sampleConfig.slug);
    expect(result).not.toBeNull();
    expect(result!.id).toBe(sampleConfig.id);
    expect(result!.tenantId).toBe(tenantA);
    expect(result!.slug).toBe(sampleConfig.slug);

    // Tenant B does NOT see Tenant A's cached config
    const otherTenantResult = await getCachedSource(redisHelper.redis, tenantB, sampleConfig.slug);
    expect(otherTenantResult).toBeNull();

    // Slug lookup resolves cleanly to Tenant A's config
    const bySlug = await getCachedSourceBySlug(redisHelper.redis, sampleConfig.slug);
    expect(bySlug?.tenantId).toBe(tenantA);
  });

  it("should invalidate cache entry only for owning tenant", async () => {
    await setCachedSource(redisHelper.redis, tenantA, sampleConfig.slug, sampleConfig);

    // Tenant B attempting invalidation must NOT evict Tenant A's cache or slug index
    await invalidateCachedSource(redisHelper.redis, tenantB, sampleConfig.slug);
    expect(await getCachedSource(redisHelper.redis, tenantA, sampleConfig.slug)).not.toBeNull();
    expect(await getCachedSourceBySlug(redisHelper.redis, sampleConfig.slug)).not.toBeNull();

    // Tenant A invalidation removes both
    await invalidateCachedSource(redisHelper.redis, tenantA, sampleConfig.slug);
    expect(await getCachedSource(redisHelper.redis, tenantA, sampleConfig.slug)).toBeNull();
    expect(await getCachedSourceBySlug(redisHelper.redis, sampleConfig.slug)).toBeNull();
  });

  it("should set TTL on cached entries", async () => {
    await setCachedSource(redisHelper.redis, tenantA, sampleConfig.slug, sampleConfig);

    const ttl = await redisHelper.redis.ttl(buildSourceCacheKey(tenantA, sampleConfig.slug));
    const slugTtl = await redisHelper.redis.ttl(buildSlugTenantKey(sampleConfig.slug));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(CACHE_TTL);
    expect(slugTtl).toBeGreaterThan(0);
    expect(slugTtl).toBeLessThanOrEqual(CACHE_TTL);
  });

  it("should overwrite existing cache entry", async () => {
    await setCachedSource(redisHelper.redis, tenantA, sampleConfig.slug, sampleConfig);

    const updatedConfig: CachedSourceConfig = {
      ...sampleConfig,
      signatureHeader: "x-stripe-signature",
      signatureAlgo: "hmac-sha1",
    };
    await setCachedSource(redisHelper.redis, tenantA, sampleConfig.slug, updatedConfig);

    const result = await getCachedSource(redisHelper.redis, tenantA, sampleConfig.slug);
    expect(result!.signatureHeader).toBe("x-stripe-signature");
    expect(result!.signatureAlgo).toBe("hmac-sha1");
  });

  it("should handle null signature fields correctly", async () => {
    const nullConfig: CachedSourceConfig = {
      ...sampleConfig,
      signatureHeader: null,
      signatureAlgo: null,
      signingSecret: null,
    };
    await setCachedSource(redisHelper.redis, tenantA, nullConfig.slug, nullConfig);

    const result = await getCachedSource(redisHelper.redis, tenantA, nullConfig.slug);
    expect(result!.signatureHeader).toBeNull();
    expect(result!.signatureAlgo).toBeNull();
    expect(result!.signingSecret).toBeNull();
  });

  it("should export CACHE_TTL as 60 seconds", () => {
    expect(CACHE_TTL).toBe(60);
  });

  it("should export CACHE_PREFIX as source:config:", () => {
    expect(CACHE_PREFIX).toBe("source:config:");
  });

  it("should throw when a pipelined SET command returns an error tuple", async () => {
    const readonlyErr = new Error("READONLY");
    const mockRedis = {
      pipeline: () => {
        const pipe = {
          set: () => pipe,
          exec: async () => [
            [null, "OK"],
            [readonlyErr, null],
          ],
        };
        return pipe;
      },
    };

    await expect(
      setCachedSource(mockRedis as never, tenantA, sampleConfig.slug, sampleConfig)
    ).rejects.toThrow("READONLY");
  });

  it("should throw when pipeline.exec() returns null", async () => {
    const mockRedis = {
      pipeline: () => {
        const pipe = {
          set: () => pipe,
          exec: async () => null,
        };
        return pipe;
      },
    };

    await expect(
      setCachedSource(mockRedis as never, tenantA, sampleConfig.slug, sampleConfig)
    ).rejects.toThrow(/pipeline execution returned null/i);
  });
});
