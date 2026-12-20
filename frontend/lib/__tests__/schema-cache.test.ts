import { describe, it, expect, vi, afterEach } from "vitest";
import { buildJsonLdSchema, SCHEMA_PRESETS } from "../credential-schema";
import {
  CredentialSchemaCache,
  DEFAULT_SCHEMA_CACHE_TTL_SECONDS,
  MAX_SCHEMA_CACHE_TTL_SECONDS,
  MIN_SCHEMA_CACHE_TTL_SECONDS,
  normalizeTtlSeconds,
  shouldRecomputeEarly,
} from "../schema-cache";
import { MemoryStore, UpstashRedisStore, type KeyValueStore } from "../shared-store";

describe("CredentialSchemaCache (#1075)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("normalizes TTL bounds safely", () => {
    expect(normalizeTtlSeconds(0)).toBe(DEFAULT_SCHEMA_CACHE_TTL_SECONDS);
    expect(normalizeTtlSeconds(-10)).toBe(DEFAULT_SCHEMA_CACHE_TTL_SECONDS);
    expect(normalizeTtlSeconds(Number.NaN)).toBe(DEFAULT_SCHEMA_CACHE_TTL_SECONDS);
    expect(normalizeTtlSeconds(1)).toBe(MIN_SCHEMA_CACHE_TTL_SECONDS);
    expect(normalizeTtlSeconds(999_999_999)).toBe(MAX_SCHEMA_CACHE_TTL_SECONDS);
    expect(normalizeTtlSeconds(120.9)).toBe(120);
  });

  it("caches immutable schema definitions and avoids repeated origin I/O", async () => {
    const store = new MemoryStore();
    const schema = buildJsonLdSchema(SCHEMA_PRESETS[0].draft);
    let loadCalls = 0;

    const cache = new CredentialSchemaCache({
      store,
      ttlSeconds: 300,
      randomFn: () => 0.99, // prevents random early expiration
    });

    const first = await cache.getOrLoad(schema.id, async () => {
      loadCalls++;
      return schema;
    });
    const second = await cache.getOrLoad(schema.id, async () => {
      loadCalls++;
      return schema;
    });

    expect(first).toEqual(schema);
    expect(second).toEqual(schema);
    expect(loadCalls).toBe(1);

    const stats = cache.getStats();
    expect(stats.misses).toBe(1);
    expect(stats.hits).toBe(1);
    expect(stats.hitRate).toBe(0.5);
  });

  it("evicts cached schemas after TTL expiration and reloads cleanly", async () => {
    vi.useFakeTimers();
    const store = new MemoryStore();
    const schema = buildJsonLdSchema(SCHEMA_PRESETS[0].draft);
    let loadCalls = 0;

    const cache = new CredentialSchemaCache({
      store,
      ttlSeconds: 5,
      randomFn: () => 1, // disable early refresh so hard TTL is exercised
    });

    await cache.getOrLoad(schema.id, async () => {
      loadCalls++;
      return schema;
    });
    expect(loadCalls).toBe(1);

    // Still valid after 3 seconds
    vi.advanceTimersByTime(3_000);
    await cache.getOrLoad(schema.id, async () => {
      loadCalls++;
      return schema;
    });
    expect(loadCalls).toBe(1);

    // Evicted after 5+ seconds
    vi.advanceTimersByTime(3_000);
    await cache.getOrLoad(schema.id, async () => {
      loadCalls++;
      return schema;
    });
    expect(loadCalls).toBe(2);
  });

  it("triggers XFetch probabilistic early expiration near TTL boundary", async () => {
    let now = 1_000_000;
    const store = new MemoryStore();
    const schema = buildJsonLdSchema(SCHEMA_PRESETS[0].draft);
    let loadCalls = 0;

    // Directly test XFetch predicate
    expect(shouldRecomputeEarly(1_000, 10_000, 50, 1.0, 0.9)).toBe(false);
    expect(shouldRecomputeEarly(9_950, 10_000, 50, 1.0, 0.1)).toBe(true);
    expect(shouldRecomputeEarly(10_000, 10_000, 50, 1.0, 0.99)).toBe(true);

    let randomVal = 0.95;
    const cache = new CredentialSchemaCache({
      store,
      ttlSeconds: 10,
      beta: 1.0,
      nowFn: () => now,
      randomFn: () => randomVal,
    });

    await cache.getOrLoad(schema.id, async () => {
      loadCalls++;
      now += 200; // simulate 200ms DB load latency (deltaMs = 200)
      return schema;
    });
    expect(loadCalls).toBe(1);

    // 1 second later with high random draw: normal cache hit
    now += 1_000;
    await cache.getOrLoad(schema.id, async () => {
      loadCalls++;
      return schema;
    });
    expect(loadCalls).toBe(1);

    // Near expiry (expiresAt = 1_010_200, now = 1_009_900, remaining = 300ms)
    // With deltaMs = 200 and random = 0.05 -> -200 * ln(0.05) ~= 599ms >= 300ms -> early refresh
    now = 1_009_900;
    randomVal = 0.05;
    await cache.getOrLoad(schema.id, async () => {
      loadCalls++;
      now += 100;
      return schema;
    });
    expect(loadCalls).toBe(2);
    expect(cache.getStats().earlyRefreshes).toBe(1);
  });

  it("coalesces concurrent cache misses (stampede protection)", async () => {
    const store = new MemoryStore();
    const schema = buildJsonLdSchema(SCHEMA_PRESETS[0].draft);
    let loadCalls = 0;

    const cache = new CredentialSchemaCache({
      store,
      ttlSeconds: 300,
    });

    // A deferred created up front: `getOrLoad` awaits the store read before it
    // invokes the loader, so resolving a variable assigned *inside* the loader
    // would race with the call below.
    let resolveLoader!: (value: typeof schema) => void;
    const pending = new Promise<typeof schema>((resolve) => {
      resolveLoader = resolve;
    });
    const loader = () => {
      loadCalls++;
      return pending;
    };

    const requests = Array.from({ length: 15 }, () => cache.getOrLoad(schema.id, loader));
    await vi.waitFor(() => expect(loadCalls).toBe(1));
    resolveLoader(schema);
    const results = await Promise.all(requests);

    expect(loadCalls).toBe(1);
    expect(results).toHaveLength(15);
    for (const r of results) {
      expect(r).toEqual(schema);
    }
    expect(cache.getStats().coalescedInFlight).toBe(14);
  });

  it("integrates with UpstashRedisStore using SET EX and GET commands", async () => {
    const kv = new Map<string, string>();
    const commands: unknown[][] = [];

    global.fetch = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      const cmd = JSON.parse(init.body as string) as unknown[];
      commands.push(cmd);
      if (cmd[0] === "GET") {
        return { ok: true, json: async () => ({ result: kv.get(String(cmd[1])) ?? null }) };
      }
      if (cmd[0] === "SET") {
        kv.set(String(cmd[1]), String(cmd[2]));
        return { ok: true, json: async () => ({ result: "OK" }) };
      }
      if (cmd[0] === "DEL") {
        kv.delete(String(cmd[1]));
        return { ok: true, json: async () => ({ result: 1 }) };
      }
      return { ok: true, json: async () => ({ result: null }) };
    }) as unknown as typeof fetch;

    const redis = new UpstashRedisStore({
      url: "https://redis.example.test",
      token: "secret-token",
    });
    const cache = new CredentialSchemaCache({
      store: redis,
      ttlSeconds: 600,
      randomFn: () => 0.99,
    });
    const schema = buildJsonLdSchema(SCHEMA_PRESETS[0].draft);
    let loads = 0;

    await cache.getOrLoad(schema.id, async () => {
      loads++;
      return schema;
    });
    await cache.getOrLoad(schema.id, async () => {
      loads++;
      return schema;
    });

    expect(loads).toBe(1);
    const setCmd = commands.find((c) => c[0] === "SET");
    expect(setCmd).toBeDefined();
    expect(setCmd?.[3]).toBe("EX");
    expect(setCmd?.[4]).toBe(600);

    await cache.invalidate(schema.id);
    expect(commands.some((c) => c[0] === "DEL")).toBe(true);
  });

  it("fails open to the origin loader when Redis is unreachable or returns corrupt JSON", async () => {
    const failingStore: KeyValueStore = {
      name: "failing-redis",
      async get() {
        throw new Error("Redis ECONNREFUSED");
      },
      async set() {
        throw new Error("Redis ECONNREFUSED");
      },
      async del() {
        throw new Error("Redis ECONNREFUSED");
      },
      async incr() {
        throw new Error("Redis ECONNREFUSED");
      },
    };

    const schema = buildJsonLdSchema(SCHEMA_PRESETS[0].draft);
    const cache = new CredentialSchemaCache({ store: failingStore });
    const loaded = await cache.getOrLoad(schema.id, async () => schema);
    expect(loaded).toEqual(schema);
    expect(cache.getStats().storeErrors).toBeGreaterThanOrEqual(2);

    // Corrupted JSON entry in cache recovers automatically
    const corruptStore = new MemoryStore();
    await corruptStore.set(`sc:schema:v1:${schema.id}`, "{not-valid-json");
    const recoveryCache = new CredentialSchemaCache({
      store: corruptStore,
      randomFn: () => 0.99,
    });
    const recovered = await recoveryCache.getOrLoad(schema.id, async () => schema);
    expect(recovered).toEqual(schema);
    expect(recoveryCache.getStats().evictions).toBe(1);
  });
});
