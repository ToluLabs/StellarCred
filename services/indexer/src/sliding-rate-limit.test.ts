/**
 * Tests for the sliding-window rate limiter (issue #1076).
 *
 * Cover the algorithm directly via `check()` with an injected clock, the
 * HTTP contract via a minimal Express app, per-class keying (IP vs API key),
 * the boundary-burst property that motivated choosing a sliding window over a
 * fixed one, store pluggability, and lifecycle (cleanup/destroy).
 */

import express from "express";
import request from "supertest";
import {
  SlidingWindowRateLimiter,
  type SlidingWindowStore,
  type WindowCounters,
} from "./sliding-rate-limit";

function makeLimiter(overrides: Partial<ConstructorParameters<typeof SlidingWindowRateLimiter>[0]> = {}) {
  return new SlidingWindowRateLimiter({ windowMs: 60_000, max: 3, ...overrides });
}

describe("SlidingWindowRateLimiter.check", () => {
  it("allows up to the limit within a window, then blocks", () => {
    const rl = makeLimiter();
    const t = 1_000_000;
    expect(rl.check("ip:a", "ip", t).remaining).toBe(2);
    expect(rl.check("ip:a", "ip", t).remaining).toBe(1);
    const third = rl.check("ip:a", "ip", t);
    expect(third.allowed).toBe(true);
    expect(third.remaining).toBe(0);
    const fourth = rl.check("ip:a", "ip", t);
    expect(fourth.allowed).toBe(false);
    expect(fourth.remaining).toBe(0);
    rl.destroy();
  });

  it("keeps separate counters per key", () => {
    const rl = makeLimiter();
    const t = 2_000_000;
    for (let i = 0; i < 3; i++) rl.check("ip:a", "ip", t);
    expect(rl.check("ip:a", "ip", t).allowed).toBe(false);
    // A different key is unaffected.
    expect(rl.check("ip:b", "ip", t).allowed).toBe(true);
    rl.destroy();
  });

  it("applies independent quotas for IP vs API-key classes", () => {
    const rl = makeLimiter({ max: 2, maxApiKey: 5 });
    const t = 3_000_000;
    // Each class advertises its own limit and exhausts at that count.
    const firstIp = rl.check("ip:x", "ip", t);
    expect(firstIp.limit).toBe(2);
    expect(firstIp.allowed).toBe(true); // 1/2
    expect(rl.check("ip:x", "ip", t).allowed).toBe(true); // 2/2
    expect(rl.check("ip:x", "ip", t).allowed).toBe(false); // 3rd blocked

    const firstKey = rl.check("apiKey:k", "apiKey", t);
    expect(firstKey.limit).toBe(5);
    expect(firstKey.allowed).toBe(true); // 1/5
    for (let i = 2; i <= 5; i++) {
      expect(rl.check("apiKey:k", "apiKey", t).allowed).toBe(true); // 2..5
    }
    expect(rl.check("apiKey:k", "apiKey", t).allowed).toBe(false); // 6th blocked
    rl.destroy();
  });

  it("fully resets after two idle windows", () => {
    const rl = makeLimiter();
    const t0 = 0;
    for (let i = 0; i < 3; i++) rl.check("ip:a", "ip", t0);
    expect(rl.check("ip:a", "ip", t0).allowed).toBe(false);
    // Two windows later there is no carried-over history.
    const later = rl.check("ip:a", "ip", t0 + 60_000 * 2 + 1);
    expect(later.allowed).toBe(true);
    expect(later.remaining).toBe(2);
    rl.destroy();
  });

  it("smooths bursts across a window boundary (vs a fixed window)", () => {
    // Fill the quota at the very end of window 1, then immediately cross into
    // window 2. A fixed-window counter would allow a fresh `max` burst; the
    // sliding estimate still counts the prior window and throttles.
    const rl = makeLimiter({ windowMs: 60_000, max: 3 });
    const endOfWindow1 = 60_000 - 1; // still inside window 1
    for (let i = 0; i < 3; i++) rl.check("ip:a", "ip", endOfWindow1);

    const startOfWindow2 = 60_000; // just crossed the boundary
    // previous=3, weight≈1.0 → estimate≈3+1 > 3, so this is blocked.
    const justAfter = rl.check("ip:a", "ip", startOfWindow2);
    expect(justAfter.allowed).toBe(false);
    rl.destroy();
  });

  it("reports the full quota and allows all when disabled", () => {
    const rl = makeLimiter({ enabled: false });
    const t = 4_000_000;
    for (let i = 0; i < 10; i++) {
      const r = rl.check("ip:a", "ip", t);
      expect(r.allowed).toBe(true);
      expect(r.remaining).toBe(3);
    }
    rl.destroy();
  });
});

describe("SlidingWindowRateLimiter identity extraction", () => {
  const rl = makeLimiter();
  afterAll(() => rl.destroy());

  function fakeReq(headers: Record<string, string | string[]>): express.Request {
    return { headers, socket: {}, ip: undefined } as unknown as express.Request;
  }

  it("prefers X-API-Key, then Bearer token, as the API-key identity", () => {
    expect(rl.identify(fakeReq({ "x-api-key": "abc" }))).toEqual({ key: "apiKey:abc", clientClass: "apiKey" });
    expect(rl.identify(fakeReq({ authorization: "Bearer tok123" }))).toEqual({
      key: "apiKey:tok123",
      clientClass: "apiKey",
    });
  });

  it("falls back to the client IP from proxy headers", () => {
    expect(rl.identify(fakeReq({ "x-forwarded-for": "198.51.100.7, 10.0.0.1" }))).toEqual({
      key: "ip:198.51.100.7",
      clientClass: "ip",
    });
    expect(rl.identify(fakeReq({ "x-real-ip": "203.0.113.9" }))).toEqual({
      key: "ip:203.0.113.9",
      clientClass: "ip",
    });
  });
});

describe("SlidingWindowRateLimiter.cleanup", () => {
  it("drops keys whose two tracked windows are fully in the past", () => {
    const store = new Map<string, WindowCounters>();
    const pluggable: SlidingWindowStore = {
      get: (k) => store.get(k),
      set: (k, v) => void store.set(k, v),
      delete: (k) => void store.delete(k),
      entries: () => store.entries(),
      clear: () => store.clear(),
    };
    const rl = new SlidingWindowRateLimiter({ windowMs: 1000, max: 5, store: pluggable });
    rl.check("ip:a", "ip", 0);
    expect(store.size).toBe(1);
    rl.cleanup(5000); // >= 2 windows later
    expect(store.size).toBe(0);
    rl.destroy();
  });
});

describe("SlidingWindowRateLimiter.middleware", () => {
  function appWith(rl: SlidingWindowRateLimiter) {
    const app = express();
    app.use(rl.middleware());
    app.get("/ping", (_req, res) => res.status(200).json({ ok: true }));
    return app;
  }

  it("sets RateLimit headers and returns 429 with Retry-After past the limit", async () => {
    const rl = makeLimiter({ max: 2 });
    const app = appWith(rl);

    const r1 = await request(app).get("/ping").set("X-Forwarded-For", "192.0.2.10");
    expect(r1.status).toBe(200);
    expect(r1.headers["ratelimit-limit"]).toBe("2");
    expect(r1.headers["ratelimit-remaining"]).toBe("1");

    const r2 = await request(app).get("/ping").set("X-Forwarded-For", "192.0.2.10");
    expect(r2.status).toBe(200);
    expect(r2.headers["ratelimit-remaining"]).toBe("0");

    const r3 = await request(app).get("/ping").set("X-Forwarded-For", "192.0.2.10");
    expect(r3.status).toBe(429);
    expect(r3.headers["retry-after"]).toBeDefined();
    expect(r3.body).toMatchObject({ error: "too many requests", retryAfter: expect.any(Number) });
    rl.destroy();
  });

  it("charges API-key traffic separately from IP traffic", async () => {
    const rl = makeLimiter({ max: 1, maxApiKey: 1 });
    const app = appWith(rl);

    // Exhaust the IP quota.
    await request(app).get("/ping").set("X-Forwarded-For", "192.0.2.20");
    const ipBlocked = await request(app).get("/ping").set("X-Forwarded-For", "192.0.2.20");
    expect(ipBlocked.status).toBe(429);

    // Same IP, now with an API key → different bucket, allowed again.
    const keyed = await request(app)
      .get("/ping")
      .set("X-Forwarded-For", "192.0.2.20")
      .set("X-API-Key", "key-1");
    expect(keyed.status).toBe(200);
    rl.destroy();
  });
});
