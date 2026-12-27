/**
 * sliding-rate-limit.ts — Sliding-window rate limiter for the indexer HTTP API.
 *
 * Algorithm: sliding-window counter. For each client key the limiter keeps the
 * request count of the current fixed window and of the one immediately before
 * it, then estimates the rolling count as
 *
 *     estimate = previous * (fraction of the previous window still inside the
 *                rolling window) + current
 *
 * This smooths the boundary bursts a plain fixed-window counter allows — the
 * failure mode the issue rejected, where a client can send `2 * max` requests
 * across a window edge — while keeping O(1) memory per key, unlike a full
 * sliding-window request log.
 *
 * Keying: an authenticated API key takes precedence over the client IP, and
 * the two client classes carry independent quotas, so a flood of anonymous
 * traffic cannot exhaust an API key's budget (or vice versa).
 *
 * The counter store is pluggable via {@link SlidingWindowStore}. The default is
 * in-process; a Redis-backed store implementing the same interface lets several
 * API instances share one rolling quota. It is kept synchronous so the default
 * stays allocation-light on the hot path.
 */

import type { Request, Response, NextFunction, RequestHandler } from "express";

/** Which quota a request is charged against. */
export type ClientClass = "ip" | "apiKey";

export interface SlidingWindowRateLimitOptions {
  /** Rolling window length in milliseconds. */
  windowMs: number;
  /** Max requests per window for anonymous (IP-keyed) clients. */
  max: number;
  /** Max requests per window for authenticated API-key clients. Defaults to `max`. */
  maxApiKey?: number;
  /** When false, every request is allowed and headers reflect the full quota. */
  enabled?: boolean;
  /** Counter store; defaults to an in-memory map. */
  store?: SlidingWindowStore;
}

export interface SlidingWindowRateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
  clientClass: ClientClass;
}

/** Two adjacent fixed-window counts the rolling estimate is derived from. */
export interface WindowCounters {
  /** Start timestamp (ms) of the current fixed window. */
  windowStart: number;
  /** Requests counted in the current window. */
  current: number;
  /** Requests counted in the immediately preceding window. */
  previous: number;
}

/**
 * Pluggable storage for sliding-window counters. The in-memory default below
 * implements it; a Redis adapter can satisfy the same shape to share state
 * across processes.
 */
export interface SlidingWindowStore {
  get(key: string): WindowCounters | undefined;
  set(key: string, counters: WindowCounters): void;
  delete(key: string): void;
  entries(): IterableIterator<[string, WindowCounters]>;
  clear(): void;
}

class InMemorySlidingWindowStore implements SlidingWindowStore {
  private map = new Map<string, WindowCounters>();
  get(key: string): WindowCounters | undefined {
    return this.map.get(key);
  }
  set(key: string, counters: WindowCounters): void {
    this.map.set(key, counters);
  }
  delete(key: string): void {
    this.map.delete(key);
  }
  entries(): IterableIterator<[string, WindowCounters]> {
    return this.map.entries();
  }
  clear(): void {
    this.map.clear();
  }
}

export class SlidingWindowRateLimiter {
  private windowMs: number;
  private max: number;
  private maxApiKey: number;
  private enabled: boolean;
  private store: SlidingWindowStore;
  private cleanupTimer?: NodeJS.Timeout;

  constructor(options: SlidingWindowRateLimitOptions) {
    this.windowMs = options.windowMs;
    this.max = options.max;
    this.maxApiKey = options.maxApiKey ?? options.max;
    this.enabled = options.enabled ?? true;
    this.store = options.store ?? new InMemorySlidingWindowStore();

    // Sweep fully-stale keys so memory tracks the active client set, not the
    // all-time one. Two windows is the oldest state the estimate can still use.
    const interval = Math.max(this.windowMs, 60000);
    this.cleanupTimer = setInterval(() => this.cleanup(), interval);
    this.cleanupTimer.unref?.();
  }

  /** Read the API key from the standard header carriers, if present. */
  public extractApiKey(req: Request): string | undefined {
    const headerKey = req.headers["x-api-key"];
    if (typeof headerKey === "string" && headerKey.trim()) {
      return headerKey.trim();
    }
    const auth = req.headers["authorization"];
    if (typeof auth === "string") {
      const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
      if (match && match[1].trim()) {
        return match[1].trim();
      }
    }
    return undefined;
  }

  /** Best-effort client IP, honoring the usual reverse-proxy headers. */
  public extractIp(req: Request): string {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string") {
      const first = forwarded.split(",")[0].trim();
      if (first) return first;
    } else if (Array.isArray(forwarded) && forwarded.length > 0) {
      const first = forwarded[0].split(",")[0].trim();
      if (first) return first;
    }

    const realIp = req.headers["x-real-ip"];
    if (typeof realIp === "string" && realIp.trim()) {
      return realIp.trim();
    }

    const cfIp = req.headers["cf-connecting-ip"];
    if (typeof cfIp === "string" && cfIp.trim()) {
      return cfIp.trim();
    }

    return req.ip || req.socket?.remoteAddress || "127.0.0.1";
  }

  /** Resolve the rate-limit identity for a request: API key wins over IP. */
  public identify(req: Request): { key: string; clientClass: ClientClass } {
    const apiKey = this.extractApiKey(req);
    if (apiKey) {
      return { key: `apiKey:${apiKey}`, clientClass: "apiKey" };
    }
    return { key: `ip:${this.extractIp(req)}`, clientClass: "ip" };
  }

  /**
   * Charge one request against `key` and report whether it is allowed. Pure
   * aside from the counter store, and `now` is injectable for tests.
   */
  public check(
    key: string,
    clientClass: ClientClass = "ip",
    now: number = Date.now(),
  ): SlidingWindowRateLimitResult {
    const limit = clientClass === "apiKey" ? this.maxApiKey : this.max;

    if (!this.enabled) {
      return {
        allowed: true,
        limit,
        remaining: limit,
        resetSeconds: Math.ceil(this.windowMs / 1000),
        clientClass,
      };
    }

    const windowStart = Math.floor(now / this.windowMs) * this.windowMs;
    let counters = this.store.get(key);

    if (!counters) {
      counters = { windowStart, current: 0, previous: 0 };
    } else if (windowStart > counters.windowStart) {
      // Rolled into a newer window. Carry the last count as `previous` only when
      // exactly one window elapsed; a larger gap means no recent history.
      const advancedByOneWindow = windowStart - counters.windowStart === this.windowMs;
      counters = {
        windowStart,
        current: 0,
        previous: advancedByOneWindow ? counters.current : 0,
      };
    }

    // How much of the previous fixed window still overlaps the rolling window.
    const elapsed = now - counters.windowStart; // 0 .. windowMs
    const previousWeight = Math.max(0, (this.windowMs - elapsed) / this.windowMs);

    counters.current += 1;
    const estimate = counters.previous * previousWeight + counters.current;
    this.store.set(key, counters);

    const allowed = estimate <= limit;
    const remaining = Math.max(0, Math.floor(limit - estimate));
    const resetSeconds = Math.max(
      1,
      Math.ceil((counters.windowStart + this.windowMs - now) / 1000),
    );

    return { allowed, limit, remaining, resetSeconds, clientClass };
  }

  /** Express middleware: sets RateLimit-* headers and 429s when over quota. */
  public middleware(): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
      if (!this.enabled) {
        return next();
      }

      const { key, clientClass } = this.identify(req);
      const result = this.check(key, clientClass);

      res.setHeader("RateLimit-Limit", result.limit);
      res.setHeader("RateLimit-Remaining", result.remaining);
      res.setHeader("RateLimit-Reset", result.resetSeconds);

      if (!result.allowed) {
        res.setHeader("Retry-After", result.resetSeconds);
        res.status(429).json({
          error: "too many requests",
          retryAfter: result.resetSeconds,
        });
        return;
      }

      next();
    };
  }

  /** Drop keys whose current and previous windows are both fully in the past. */
  public cleanup(now: number = Date.now()): void {
    for (const [key, counters] of this.store.entries()) {
      if (now - counters.windowStart >= this.windowMs * 2) {
        this.store.delete(key);
      }
    }
  }

  public reset(): void {
    this.store.clear();
  }

  public destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
    this.store.clear();
  }
}
