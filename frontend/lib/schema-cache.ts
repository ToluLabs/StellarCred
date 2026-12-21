/**
 * schema-cache.ts — Redis caching layer for immutable credential schema
 * definitions with probabilistic early expiration (XFetch stampede protection)
 * and TTL eviction policies (#1075).
 *
 * Uses the repo's pluggable {@link KeyValueStore} (`UpstashRedisStore` in
 * distributed deployments, `MemoryStore` locally) so no additional runtime
 * dependencies are required.
 */

import type { JsonLdCredentialSchema } from "./credential-schema";
import { getSharedStore, type KeyValueStore } from "./shared-store";

export const DEFAULT_SCHEMA_CACHE_TTL_SECONDS = 3_600; // 1 hour
export const MIN_SCHEMA_CACHE_TTL_SECONDS = 1;
export const MAX_SCHEMA_CACHE_TTL_SECONDS = 86_400 * 7; // 7 days
export const DEFAULT_STAMPEDE_BETA = 1.0;
export const DEFAULT_SCHEMA_CACHE_PREFIX = "sc:schema:v1:";

export interface SchemaCacheEntry<T> {
  /** Envelope format version for safe deserialization across deploys. */
  v: 1;
  /** Immutable credential schema payload. */
  value: T;
  /** Time taken (ms) to compute/load the schema from the origin store. */
  deltaMs: number;
  /** Unix timestamp (ms) when the entry was written. */
  cachedAtMs: number;
  /** Unix timestamp (ms) when the entry expires under its TTL policy. */
  expiresAtMs: number;
}

export interface SchemaCacheOptions {
  /** Backing key-value store (defaults to shared Upstash Redis / Memory store). */
  store?: KeyValueStore;
  /** Default TTL in seconds for cached schema definitions. */
  ttlSeconds?: number;
  /**
   * XFetch beta factor (> 0) controlling probabilistic early expiration.
   * Larger values trigger earlier background/proactive recomputation.
   */
  beta?: number;
  /** Redis key prefix for namespace isolation. */
  keyPrefix?: string;
  /** Clock provider (injectable for deterministic tests). */
  nowFn?: () => number;
  /** Random provider returning values in (0, 1] (injectable for deterministic tests). */
  randomFn?: () => number;
}

export interface SchemaCacheStats {
  hits: number;
  misses: number;
  earlyRefreshes: number;
  coalescedInFlight: number;
  evictions: number;
  storeErrors: number;
  hitRate: number;
}

/**
 * Clamp a requested TTL (in seconds) within safe policy bounds.
 */
export function normalizeTtlSeconds(ttlSeconds: number): number {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    return DEFAULT_SCHEMA_CACHE_TTL_SECONDS;
  }
  return Math.min(
    MAX_SCHEMA_CACHE_TTL_SECONDS,
    Math.max(MIN_SCHEMA_CACHE_TTL_SECONDS, Math.floor(ttlSeconds)),
  );
}

/**
 * XFetch probabilistic early expiration predicate (Vattani et al., VLDB 2015).
 *
 * Returns `true` when the cache entry should be proactively refreshed before
 * its hard TTL expires:
 *
 *   nowMs - deltaMs * beta * ln(u) >= expiresAtMs,  where u in (0, 1]
 *
 * Since `ln(u) <= 0`, `-deltaMs * beta * ln(u) >= 0`, so the probability of
 * early refresh grows smoothly as `nowMs` approaches `expiresAtMs` and scales
 * proportionally with recomputation cost `deltaMs`.
 */
export function shouldRecomputeEarly(
  nowMs: number,
  expiresAtMs: number,
  deltaMs: number,
  beta = DEFAULT_STAMPEDE_BETA,
  randomValue = Math.random(),
): boolean {
  if (nowMs >= expiresAtMs) {
    return true;
  }
  if (deltaMs <= 0 || beta <= 0) {
    return false;
  }
  // Guard against Math.log(0) = -Infinity.
  const u = Math.min(1, Math.max(Number.EPSILON, randomValue));
  const gap = -deltaMs * beta * Math.log(u);
  return nowMs + gap >= expiresAtMs;
}

function parseEnvelope<T>(raw: string): SchemaCacheEntry<T> | null {
  try {
    const parsed = JSON.parse(raw) as Partial<SchemaCacheEntry<T>>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.v !== 1 ||
      typeof parsed.expiresAtMs !== "number" ||
      typeof parsed.deltaMs !== "number" ||
      typeof parsed.cachedAtMs !== "number" ||
      !("value" in parsed)
    ) {
      return null;
    }
    return parsed as SchemaCacheEntry<T>;
  } catch {
    return null;
  }
}

/**
 * Redis-backed schema cache with probabilistic early expiration (XFetch),
 * in-process singleflight request coalescing, and bounded TTL eviction.
 */
export class CredentialSchemaCache<T = JsonLdCredentialSchema> {
  private readonly store: KeyValueStore;
  private readonly defaultTtlSeconds: number;
  private readonly beta: number;
  private readonly keyPrefix: string;
  private readonly nowFn: () => number;
  private readonly randomFn: () => number;
  private readonly inFlight = new Map<string, Promise<T>>();

  private hits = 0;
  private misses = 0;
  private earlyRefreshes = 0;
  private coalescedInFlight = 0;
  private evictions = 0;
  private storeErrors = 0;

  constructor(options: SchemaCacheOptions = {}) {
    this.store = options.store ?? getSharedStore();
    this.defaultTtlSeconds = normalizeTtlSeconds(
      options.ttlSeconds ?? DEFAULT_SCHEMA_CACHE_TTL_SECONDS,
    );
    this.beta = options.beta !== undefined && options.beta > 0 ? options.beta : DEFAULT_STAMPEDE_BETA;
    this.keyPrefix = options.keyPrefix ?? DEFAULT_SCHEMA_CACHE_PREFIX;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.randomFn = options.randomFn ?? (() => Math.random());
  }

  private cacheKey(schemaId: string): string {
    return `${this.keyPrefix}${schemaId.trim()}`;
  }

  /**
   * Fetch an immutable schema by id, serving from Redis/KV cache whenever fresh.
   *
   * - On cache hit with low expiration pressure: returns cached value with zero origin I/O.
   * - On probabilistic early expiration: refreshes proactively while coalescing concurrent callers.
   * - On cache miss or hard TTL expiration: loads once via singleflight and caches with TTL.
   * - On backing Redis error: fails open to `loader` so verification is never blocked.
   */
  async getOrLoad(
    schemaId: string,
    loader: () => Promise<T>,
    ttlSeconds?: number,
  ): Promise<T> {
    const key = this.cacheKey(schemaId);
    const effectiveTtl = normalizeTtlSeconds(ttlSeconds ?? this.defaultTtlSeconds);
    const nowMs = this.nowFn();

    let raw: string | null = null;
    try {
      raw = await this.store.get(key);
    } catch {
      this.storeErrors++;
    }

    if (raw !== null) {
      const entry = parseEnvelope<T>(raw);
      if (entry && nowMs < entry.expiresAtMs) {
        const earlyRefresh = shouldRecomputeEarly(
          nowMs,
          entry.expiresAtMs,
          entry.deltaMs,
          this.beta,
          this.randomFn(),
        );
        if (!earlyRefresh) {
          this.hits++;
          return entry.value;
        }
        this.earlyRefreshes++;
        return this.loadWithSingleflight(key, loader, effectiveTtl);
      }
      // Hard TTL expired or corrupted envelope.
      this.evictions++;
    }

    this.misses++;
    return this.loadWithSingleflight(key, loader, effectiveTtl);
  }

  private loadWithSingleflight(
    key: string,
    loader: () => Promise<T>,
    ttlSeconds: number,
  ): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) {
      this.coalescedInFlight++;
      return existing;
    }

    const promise = (async () => {
      const startedAt = this.nowFn();
      const value = await loader();
      const finishedAt = this.nowFn();
      const deltaMs = Math.max(1, finishedAt - startedAt);
      const envelope: SchemaCacheEntry<T> = {
        v: 1,
        value,
        deltaMs,
        cachedAtMs: finishedAt,
        expiresAtMs: finishedAt + ttlSeconds * 1000,
      };
      try {
        await this.store.set(key, JSON.stringify(envelope), ttlSeconds);
      } catch {
        this.storeErrors++;
      }
      return value;
    })().finally(() => {
      this.inFlight.delete(key);
    });

    this.inFlight.set(key, promise);
    return promise;
  }

  /**
   * Proactively populate the cache with known immutable schema definitions.
   */
  async set(schemaId: string, value: T, ttlSeconds?: number): Promise<void> {
    const key = this.cacheKey(schemaId);
    const effectiveTtl = normalizeTtlSeconds(ttlSeconds ?? this.defaultTtlSeconds);
    const nowMs = this.nowFn();
    const envelope: SchemaCacheEntry<T> = {
      v: 1,
      value,
      deltaMs: 1,
      cachedAtMs: nowMs,
      expiresAtMs: nowMs + effectiveTtl * 1000,
    };
    try {
      await this.store.set(key, JSON.stringify(envelope), effectiveTtl);
    } catch {
      this.storeErrors++;
    }
  }

  /**
   * Explicitly evict a cached schema definition.
   */
  async invalidate(schemaId: string): Promise<void> {
    const key = this.cacheKey(schemaId);
    try {
      await this.store.del(key);
      this.evictions++;
    } catch {
      this.storeErrors++;
    }
  }

  /**
   * Snapshot of cache hit/miss, early-refresh, and stampede-coalescing metrics.
   */
  getStats(): SchemaCacheStats {
    const totalLookups = this.hits + this.misses + this.earlyRefreshes;
    return {
      hits: this.hits,
      misses: this.misses,
      earlyRefreshes: this.earlyRefreshes,
      coalescedInFlight: this.coalescedInFlight,
      evictions: this.evictions,
      storeErrors: this.storeErrors,
      hitRate: totalLookups > 0 ? this.hits / totalLookups : 0,
    };
  }
}

let _defaultSchemaCache: CredentialSchemaCache<JsonLdCredentialSchema> | null = null;

/**
 * Return the process-wide immutable credential schema cache singleton.
 */
export function getCredentialSchemaCache(): CredentialSchemaCache<JsonLdCredentialSchema> {
  if (!_defaultSchemaCache) {
    _defaultSchemaCache = new CredentialSchemaCache<JsonLdCredentialSchema>();
  }
  return _defaultSchemaCache;
}

/**
 * Reset or override the default schema cache singleton in tests.
 */
export function setCredentialSchemaCacheForTesting(
  cache: CredentialSchemaCache<JsonLdCredentialSchema> | null,
): void {
  _defaultSchemaCache = cache;
}
