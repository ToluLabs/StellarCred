// @stellarcred/sdk â€” shared claim-checking core
//
// Authoritative module holding the complete claim-checking machinery:
// config, low-level ProofRegistry reads, and the public functions
// (`hasClaim`, `hasClaims`, `getClaim`, `getClaims`, `verifyPreset`, `watchClaim`)
// plus all associated types and error classes.
//
// `index.ts`, `core.ts`, `react.ts`, `server.ts`, and `challenge.ts` all import
// from here, so nothing in this module imports back from those files â€” keeping
// the module graph acyclic.

import type { Client as ProofRegistryClient } from "../../proof-registry/src/index";
import {
  IndexerError,
  evaluateClaimRow,
  fetchWalletClaims,
  findClaimRow,
  type IndexerClaimRow,
} from "./indexer";
// RpcError has been moved to ./errors.ts (issue #404)
import {
  RpcError,
  ContractError,
  ContractErrorCode,
  parseContractError,
  TransactionSubmissionError,
  classifyVerificationError,
  safeVerificationMessage,
  VerificationError,
  type VerificationErrorCategory,
  type VerificationErrorCode,
} from "./errors";
import { ClaimCache, claimCacheKey, type ClaimCacheKey } from "./claim-cache";
import {
  abortReason,
  computeBackoffDelay,
  isJitterOption,
  resolveJitter,
  sleep,
  type JitterOption,
} from "./backoff";
import {
  RpcFailoverPool,
  fetchWithFailover,
  normalizeEndpointUrls,
  parseEndpointListEnv,
  type HorizonFetchOptions,
  type RpcEndpointHealth,
  type RpcFailoverAttemptMeta,
  type RpcFailoverExecuteOptions,
  type RpcFailoverOptions,
} from "./rpc-failover";

export { IndexerError };
export { computeBackoffDelay } from "./backoff";
export type { BackoffPolicy, JitterOption, JitterStrategy } from "./backoff";
export type { IndexerClaimRow };

// ---------------------------------------------------------------------------
// Runtime environment detection
// ---------------------------------------------------------------------------

/**
 * Returns true when the SDK is running in a browser (or browser-like) context.
 * Used only for development-mode boundary warnings â€” never throws.
 */
function isBrowser(): boolean {
  return typeof window !== "undefined";
}

/**
 * Returns true when the current process is running in development mode.
 * Recognises the conventional NODE_ENV values used by Next.js, Vite, CRA,
 * and bare Node.js scripts. Always returns false when `process` is undefined
 * (e.g. a plain browser bundle without an env shim).
 */
function isDev(): boolean {
  if (typeof process === "undefined") return false;
  const nodeEnv = (process.env as Record<string, string | undefined>).NODE_ENV;
  return nodeEnv !== "production";
}

/**
 * Fires a one-time `console.warn` when `configure()` is called from a browser
 * context with values that look like they came from server-only environment
 * variables (i.e. variables that are never injected into browser bundles by
 * Next.js / Vite / CRA because they lack the `NEXT_PUBLIC_` / `VITE_` prefix).
 */
let _warnedBoundaryViolation = false;

/**
 * @internal â€” test-only hook to reset the one-shot boundary violation flag
 * between test cases. Not part of the public API.
 */
export function __resetBoundaryWarningForTesting(): void {
  _warnedBoundaryViolation = false;
}

function warnOnClientServerBoundaryViolation(opts: { registryId?: string; rpcUrl?: string }): void {
  if (!isBrowser()) return;
  if (!isDev()) return;
  if (_warnedBoundaryViolation) return;

  const proc =
    typeof process !== "undefined" ? (process.env as Record<string, string | undefined>) : {};

  const leakedServerVar =
    !!proc["STELLARCRED_REGISTRY_ID"] ||
    !!proc["STELLARCRED_RPC_URL"] ||
    !!proc["STELLARCRED_NETWORK_PASSPHRASE"] ||
    !!proc["STELLARCRED_BASE_URL"] ||
    !!proc["STELLARCRED_NETWORK"];

  const serverEnvRegistryId = proc["STELLARCRED_REGISTRY_ID"] ?? proc["PROOF_REGISTRY_ID"];
  const serverEnvRpcUrl = proc["STELLARCRED_RPC_URL"];
  const configMatchesServerVar =
    (opts.registryId !== undefined &&
      opts.registryId !== "" &&
      opts.registryId === serverEnvRegistryId) ||
    (opts.rpcUrl !== undefined && opts.rpcUrl !== "" && opts.rpcUrl === serverEnvRpcUrl);

  if (!leakedServerVar && !configMatchesServerVar) return;

  _warnedBoundaryViolation = true;

  console.warn(
    "[StellarCred] configure() was called in a browser context with values that " +
      "appear to come from server-only environment variables (e.g. STELLARCRED_REGISTRY_ID " +
      "or PROOF_REGISTRY_ID without the NEXT_PUBLIC_ prefix).\n\n" +
      "The ProofRegistry contract ID and RPC URL are read-only infrastructure config " +
      "that is safe to expose to the client â€” but they must reach the browser through " +
      "public env vars (NEXT_PUBLIC_PROOF_REGISTRY_ID / NEXT_PUBLIC_RPC_URL in Next.js, " +
      "VITE_* in Vite) rather than server-only names.\n\n" +
      "If you are verifying claims server-side (recommended for access control), " +
      "import from '@stellarcred/sdk/server' instead â€” the intent is explicit at " +
      "the import site and this warning will not fire.\n\n" +
      "See the SDK README Â§Trust boundary for details. " +
      "This warning only appears in development mode.",
  );
}

let _warnedIndexerKeyInBrowser = false;

/**
 * An indexer API key is a secret, unlike `registryId`/`rpcUrl` which are
 * read-only infrastructure config that is safe to publish. Shipping it to a
 * browser hands it to every visitor, so warn loudly rather than treating it as
 * another boundary-var mixup.
 */
function warnOnIndexerKeyInBrowser(indexerApiKey?: string): void {
  if (!isBrowser() || !isDev() || _warnedIndexerKeyInBrowser) return;
  if (!indexerApiKey) return;

  _warnedIndexerKeyInBrowser = true;

  console.warn(
    "[StellarCred] configure() was called in a browser context with an " +
      "`indexerApiKey`. That key is a secret and is now exposed to every visitor " +
      "of this site.\n\n" +
      "Read claims from the browser without a key (leave `indexerApiKey` unset), " +
      "or proxy indexer reads through your own backend and keep the key " +
      "server-side. Note also that the indexer's CORS policy does not allow the " +
      "X-API-Key header from a browser.\n\nThis warning only appears in development mode.",
  );
}

// ---------------------------------------------------------------------------
// Runtime configuration
// ---------------------------------------------------------------------------

function env(key: string, nextPublicKey?: string): string {
  if (typeof process === "undefined") return "";
  return (
    (process.env as Record<string, string | undefined>)[key] ??
    (nextPublicKey
      ? ((process.env as Record<string, string | undefined>)[nextPublicKey] ?? "")
      : "")
  );
}

// Single network selector (Issue #408)
export type StellarNetwork = "testnet" | "mainnet" | "futurenet";

export const NETWORK_PRESETS: Record<
  StellarNetwork,
  { rpcUrl: string; horizonUrl: string; networkPassphrase: string }
> = {
  testnet: {
    rpcUrl: "https://soroban-testnet.stellar.org",
    horizonUrl: "https://horizon-testnet.stellar.org",
    networkPassphrase: "Test SDF Network ; September 2015",
  },
  mainnet: {
    rpcUrl: "https://soroban.stellar.org",
    horizonUrl: "https://horizon.stellar.org",
    networkPassphrase: "Public Global Stellar Network ; September 2015",
  },
  futurenet: {
    rpcUrl: "https://soroban-futurenet.stellar.org",
    horizonUrl: "https://horizon-futurenet.stellar.org",
    networkPassphrase: "Test SDF Future Network ; October 2022",
  },
};

function parseNetwork(raw: string | undefined): StellarNetwork {
  const key = (raw ?? "").trim().toLowerCase();
  if (key === "public" || key === "main") return "mainnet";
  if (key === "testnet" || key === "mainnet" || key === "futurenet") return key;
  return "testnet";
}

const _preset =
  NETWORK_PRESETS[parseNetwork(env("STELLARCRED_NETWORK", "NEXT_PUBLIC_STELLAR_NETWORK"))];

/** Passed to the operation on every attempt made by {@link withRetry}. */
export interface RetryContext {
  /** Number of retries made so far: 0 on the first call, 1 on the first retry. */
  attempt: number;
  /** The caller's abort signal, if any. Forward it to `fetch` and friends. */
  signal?: AbortSignal;
}

/** Details of a retry that {@link withRetry} is about to make. */
export interface RetryAttemptInfo {
  /** 1-based retry number (1 is the first retry). */
  attempt: number;
  /** Exact delay in milliseconds before this retry. */
  delayMs: number;
  /** The error that caused the retry. */
  error: unknown;
  /** Milliseconds spent since the first attempt started. */
  elapsedMs: number;
}

/**
 * Per-call retry settings. Omitted fields fall back to {@link configure}.
 *
 * Ceilings: `retries` caps the number of retries, `maxDelayMs` caps any single
 * delay, and `maxElapsedMs` caps the total time spent retrying.
 */
export interface RetryOptions {
  /** Maximum number of retries after the first attempt. Default 3. */
  retries?: number;
  /** Smallest delay, and the starting point of the backoff curve. Default 500 ms. */
  baseDelayMs?: number;
  /** Largest single delay between attempts. Default 5000 ms. */
  maxDelayMs?: number;
  /**
   * Total retry budget in milliseconds, measured from the first attempt. A
   * retry whose delay would end past the budget is not made; the last error is
   * thrown instead. Default: no budget.
   */
  maxElapsedMs?: number;
  /**
   * How delays are randomised. `true` (default) is `"full"`, `false` is
   * `"none"`. See {@link JitterStrategy}.
   */
  jitter?: JitterOption;
  /**
   * Stops retrying when aborted: a pending delay is cancelled and the abort
   * reason is thrown. Also passed to the operation through {@link RetryContext}.
   */
  signal?: AbortSignal;
  /**
   * Called before each retry with the exact delay. Exceptions thrown by this
   * hook are ignored so a logging hook cannot break the retry loop.
   */
  onRetry?: (info: RetryAttemptInfo) => void;
}

/**
 * Where a claim read is sourced from. Defaults to `"chain"`.
 *
 * - `"chain"` — simulate against ProofRegistry. Trust-minimised: the only
 *   thing you trust is the contract. This is the default and the only mode
 *   that should gate access on its own.
 * - `"indexer"` — read from an operator-run indexer over HTTP. Much faster,
 *   but the indexer is an **off-chain cache of public chain data**. It can be
 *   stale, lagging, or wrong, and you are trusting whoever runs it. Never use
 *   this as the sole basis for a security decision.
 * - `"indexer-verified"` — read from the indexer, then confirm the answer
 *   against the chain and return the chain's result. Costs a chain read, so it
 *   is not faster than `"chain"`; its value is that a disagreement between the
 *   two is surfaced, which tells an operator their indexer has drifted.
 */
export type ClaimSource = "chain" | "indexer" | "indexer-verified";

export interface SDKConfig {
  registryId?: string;
  rpcUrl?: string;
  /**
   * Prioritized list of Soroban RPC endpoints for automatic failover (#1058).
   * The first entry is the primary endpoint; on timeout, HTTP 5xx, HTTP 429,
   * or network error the SDK automatically fails over to the next healthy node.
   * When provided, `rpcUrl` is kept in sync with `rpcUrls[0]`.
   */
  rpcUrls?: readonly string[];
  /** Primary Horizon node URL (defaults to the active network preset). */
  horizonUrl?: string;
  /**
   * Prioritized list of Horizon node endpoints for automatic failover (#1058).
   * When provided, `horizonUrl` is kept in sync with `horizonUrls[0]`.
   */
  horizonUrls?: readonly string[];
  /** Tuning and hooks for automatic RPC / Horizon failover (#1058). */
  failover?: RpcFailoverOptions;
  networkPassphrase?: string;
  baseUrl?: string;
  requestTimeoutMs?: number;
  /** Default retry ceiling for every RPC and indexer call. See {@link RetryOptions.retries}. */
  retries?: number;
  /** See {@link RetryOptions.baseDelayMs}. */
  baseDelayMs?: number;
  /** See {@link RetryOptions.maxDelayMs}. */
  maxDelayMs?: number;
  /** See {@link RetryOptions.maxElapsedMs}. Default `Infinity` (no budget). */
  maxElapsedMs?: number;
  /** See {@link RetryOptions.jitter}. Default `true` (full jitter). */
  jitter?: JitterOption;
  /**
   * IssuerRegistry contract id. Only needed for the issuer reads in
   * `issuers.ts` (`listIssuers`, `getIssuer`, `isValidIssuer`); claim checks
   * never read it.
   */
  issuerRegistryId?: string;
  /**
   * Base URL of a StellarCred indexer, e.g. `https://indexer.example.com`.
   * Required before any read can use `source: "indexer"` or
   * `source: "indexer-verified"`; without it those reads fail soft exactly as
   * an unconfigured `registryId` does for chain reads.
   */
  indexerUrl?: string;
  /**
   * API key for indexers that gate `/claims` behind one. This is a secret —
   * there is deliberately no `NEXT_PUBLIC_` fallback for it, and configuring
   * it from a browser context warns in development.
   */
  indexerApiKey?: string;
  /**
   * How long indexer results for a wallet are reused, in milliseconds. Exists
   * so a `getClaims`/`hasClaims` fan-out over N credential types issues one
   * HTTP request instead of N. Set to `0` to disable. Only ever affects
   * `source: "indexer"` and `source: "indexer-verified"` reads — chain reads
   * are only ever cached by the opt-in {@link SDKConfig.claimCache}.
   */
  indexerCacheMs?: number;
  /**
   * Opt-in in-memory cache for `hasClaim` / `hasClaims` / `getClaim` /
   * `verifyPreset` results. When `true`, a repeated read of the same wallet,
   * credential type, threshold, trusted-issuer set and source is answered
   * locally for {@link SDKConfig.claimCacheTtlMs} instead of hitting the RPC
   * (or indexer) again. Disabled by default.
   *
   * Only successful reads are cached — a fail-soft `false` caused by an RPC
   * error or missing configuration never is. A cached `valid` answer never
   * outlives the credential's own on-chain expiry. After a submission you know
   * about, call {@link invalidateClaimCache}; pass `fresh: true` on a read to
   * skip the cache for that call.
   */
  claimCache?: boolean;
  /** How long a cached claim read is reused, in milliseconds. Default 30 000. */
  claimCacheTtlMs?: number;
  /**
   * Upper bound on cached entries; the oldest are evicted first. Default 1000.
   * Keeps a long-running server that checks many wallets from growing without
   * bound.
   */
  claimCacheMaxEntries?: number;
}

function resolveDefaultEndpoints(
  listEnvKey: string,
  listNextPublicKey: string,
  singleEnvKey: string,
  singleNextPublicKey: string,
  presetUrl: string,
): { primary: string; urls: string[] } {
  const fromList = parseEndpointListEnv(env(listEnvKey, listNextPublicKey));
  if (fromList.length > 0) {
    return { primary: fromList[0], urls: fromList };
  }
  const single = env(singleEnvKey, singleNextPublicKey) || presetUrl;
  return { primary: single, urls: single ? [single] : [] };
}

const _defaultRpc = resolveDefaultEndpoints(
  "STELLARCRED_RPC_URLS",
  "NEXT_PUBLIC_RPC_URLS",
  "STELLARCRED_RPC_URL",
  "NEXT_PUBLIC_RPC_URL",
  _preset.rpcUrl,
);

const _defaultHorizon = resolveDefaultEndpoints(
  "STELLARCRED_HORIZON_URLS",
  "NEXT_PUBLIC_HORIZON_URLS",
  "STELLARCRED_HORIZON_URL",
  "NEXT_PUBLIC_HORIZON_URL",
  _preset.horizonUrl,
);

const DEFAULT_CONFIG: Required<SDKConfig> = {
  registryId: env("STELLARCRED_REGISTRY_ID", "NEXT_PUBLIC_PROOF_REGISTRY_ID"),
  rpcUrl: _defaultRpc.primary,
  rpcUrls: _defaultRpc.urls,
  horizonUrl: _defaultHorizon.primary,
  horizonUrls: _defaultHorizon.urls,
  failover: {},
  networkPassphrase:
    env("STELLARCRED_NETWORK_PASSPHRASE", "NEXT_PUBLIC_NETWORK_PASSPHRASE") ||
    _preset.networkPassphrase,
  baseUrl:
    env("STELLARCRED_BASE_URL", "NEXT_PUBLIC_STELLARCRED_BASE_URL") || "https://stellarcred.xyz",
  requestTimeoutMs: 10_000,
  retries: 3,
  baseDelayMs: 500,
  issuerRegistryId: env("STELLARCRED_ISSUER_REGISTRY_ID", "NEXT_PUBLIC_ISSUER_REGISTRY_ID"),
  maxDelayMs: 5000,
  maxElapsedMs: Number.POSITIVE_INFINITY,
  jitter: true,
  indexerUrl: env("STELLARCRED_INDEXER_URL", "NEXT_PUBLIC_INDEXER_URL"),
  indexerApiKey: env("STELLARCRED_INDEXER_API_KEY"),
  indexerCacheMs: 2000,
  claimCache: false,
  claimCacheTtlMs: 30_000,
  claimCacheMaxEntries: 1000,
};

function assertValidClaimCacheConfig(opts: SDKConfig): void {
  if (
    opts.claimCacheTtlMs !== undefined &&
    !(Number.isFinite(opts.claimCacheTtlMs) && opts.claimCacheTtlMs > 0)
  ) {
    throw new ConfigError(
      `claimCacheTtlMs must be a positive number of milliseconds, got ${opts.claimCacheTtlMs}`,
    );
  }
  if (
    opts.claimCacheMaxEntries !== undefined &&
    !(Number.isInteger(opts.claimCacheMaxEntries) && opts.claimCacheMaxEntries > 0)
  ) {
    throw new ConfigError(
      `claimCacheMaxEntries must be a positive integer, got ${opts.claimCacheMaxEntries}`,
    );
  }
}

/**
 * Reject retry settings that would make `withRetry` spin or never return:
 * negative or fractional retry counts, negative or non-finite delays, a
 * non-positive budget, or an unknown jitter strategy.
 */
function assertValidRetryConfig(opts: Omit<RetryOptions, "signal" | "onRetry">): void {
  if (opts.retries !== undefined && !(Number.isInteger(opts.retries) && opts.retries >= 0)) {
    throw new ConfigError(`retries must be a non-negative integer, got ${opts.retries}`);
  }
  for (const key of ["baseDelayMs", "maxDelayMs"] as const) {
    const value = opts[key];
    if (value !== undefined && !(Number.isFinite(value) && value >= 0)) {
      throw new ConfigError(`${key} must be a non-negative number of milliseconds, got ${value}`);
    }
  }
  if (
    opts.maxElapsedMs !== undefined &&
    !(typeof opts.maxElapsedMs === "number" && opts.maxElapsedMs > 0)
  ) {
    throw new ConfigError(
      `maxElapsedMs must be a positive number of milliseconds (or Infinity), got ${opts.maxElapsedMs}`,
    );
  }
  if (opts.jitter !== undefined && !isJitterOption(opts.jitter)) {
    throw new ConfigError(
      `jitter must be true, false, "decorrelated", "full", "equal" or "none", got ${String(opts.jitter)}`,
    );
  }
}

function assertValidFailoverConfig(opts: SDKConfig): {
  nextRpcUrls?: string[];
  nextHorizonUrls?: string[];
} {
  let nextRpcUrls: string[] | undefined;
  let nextHorizonUrls: string[] | undefined;

  if (opts.rpcUrls !== undefined) {
    if (!Array.isArray(opts.rpcUrls) || opts.rpcUrls.length === 0) {
      throw new ConfigError("rpcUrls must be a non-empty array of HTTP(S) endpoint URLs");
    }
    const combined = opts.rpcUrl ? [opts.rpcUrl, ...opts.rpcUrls] : [...opts.rpcUrls];
    try {
      nextRpcUrls = normalizeEndpointUrls(combined, "rpcUrls");
    } catch (err) {
      throw new ConfigError(err instanceof Error ? err.message : String(err));
    }
  } else if (opts.rpcUrl !== undefined) {
    if (opts.rpcUrl === "") {
      nextRpcUrls = [];
    } else {
      try {
        nextRpcUrls = normalizeEndpointUrls([opts.rpcUrl], "rpcUrl");
      } catch (err) {
        throw new ConfigError(err instanceof Error ? err.message : String(err));
      }
    }
  }

  if (opts.horizonUrls !== undefined) {
    if (!Array.isArray(opts.horizonUrls) || opts.horizonUrls.length === 0) {
      throw new ConfigError("horizonUrls must be a non-empty array of HTTP(S) endpoint URLs");
    }
    const combined = opts.horizonUrl ? [opts.horizonUrl, ...opts.horizonUrls] : [...opts.horizonUrls];
    try {
      nextHorizonUrls = normalizeEndpointUrls(combined, "horizonUrls");
    } catch (err) {
      throw new ConfigError(err instanceof Error ? err.message : String(err));
    }
  } else if (opts.horizonUrl !== undefined) {
    if (opts.horizonUrl === "") {
      nextHorizonUrls = [];
    } else {
      try {
        nextHorizonUrls = normalizeEndpointUrls([opts.horizonUrl], "horizonUrl");
      } catch (err) {
        throw new ConfigError(err instanceof Error ? err.message : String(err));
      }
    }
  }

  if (opts.failover !== undefined) {
    const { cooldownMs, failureThreshold } = opts.failover;
    if (cooldownMs !== undefined && !(Number.isFinite(cooldownMs) && cooldownMs >= 0)) {
      throw new ConfigError(
        `failover.cooldownMs must be a non-negative number of milliseconds, got ${cooldownMs}`,
      );
    }
    if (
      failureThreshold !== undefined &&
      !(Number.isInteger(failureThreshold) && failureThreshold >= 1)
    ) {
      throw new ConfigError(
        `failover.failureThreshold must be a positive integer, got ${failureThreshold}`,
      );
    }
  }

  return { nextRpcUrls, nextHorizonUrls };
}

let _config: Required<SDKConfig> = {
  ...DEFAULT_CONFIG,
  rpcUrls: [...DEFAULT_CONFIG.rpcUrls],
  horizonUrls: [...DEFAULT_CONFIG.horizonUrls],
  failover: { ...DEFAULT_CONFIG.failover },
};
const _claimCache = new ClaimCache();

let _sorobanPool: RpcFailoverPool | null = null;
let _horizonPool: RpcFailoverPool | null = null;

function getSorobanPool(): RpcFailoverPool | null {
  if (_config.rpcUrls.length === 0) return null;
  if (!_sorobanPool) {
    _sorobanPool = new RpcFailoverPool(_config.rpcUrls, "soroban", _config.failover);
  }
  return _sorobanPool;
}

function getHorizonPool(): RpcFailoverPool | null {
  if (_config.horizonUrls.length === 0) return null;
  if (!_horizonPool) {
    _horizonPool = new RpcFailoverPool(_config.horizonUrls, "horizon", _config.failover);
  }
  return _horizonPool;
}

/**
 * Override SDK defaults at runtime. Call this once at app startup before any
 * `hasClaim` / `getClaims` calls. Each key is optional — omitted keys keep
 * their env-var-derived or default values.
 */
export function configure(opts: SDKConfig): void {
  warnOnClientServerBoundaryViolation({
    registryId: opts.registryId,
    rpcUrl: opts.rpcUrl ?? opts.rpcUrls?.[0],
  });
  warnOnIndexerKeyInBrowser(opts.indexerApiKey);
  assertValidClaimCacheConfig(opts);
  assertValidRetryConfig(opts);
  const { nextRpcUrls, nextHorizonUrls } = assertValidFailoverConfig(opts);

  const mergedFailover =
    opts.failover !== undefined ? { ..._config.failover, ...opts.failover } : _config.failover;

  _config = {
    ..._config,
    ...opts,
    rpcUrls: nextRpcUrls ?? _config.rpcUrls,
    rpcUrl: nextRpcUrls !== undefined ? (nextRpcUrls[0] ?? "") : _config.rpcUrl,
    horizonUrls: nextHorizonUrls ?? _config.horizonUrls,
    horizonUrl: nextHorizonUrls !== undefined ? (nextHorizonUrls[0] ?? "") : _config.horizonUrl,
    failover: mergedFailover,
  };
  // Cached answers may have come from another registry, RPC or network.
  _claimCache.clear();
  // Cached clients and failover pools are bound to the old config — drop them
  // so the next read rebuilds against the new endpoints / options.
  _clients.clear();
  _sorobanPool = null;
  _horizonPool = null;
  // Cached rows may have come from the previous indexerUrl/apiKey.
  clearIndexerCache();
}

/**
 * Read the current runtime configuration (read-only snapshot).
 */
export function getConfig(): Readonly<Required<SDKConfig>> {
  return {
    ..._config,
    rpcUrls: [..._config.rpcUrls],
    horizonUrls: [..._config.horizonUrls],
    failover: { ..._config.failover },
  };
}

/**
 * Reset config back to initial env defaults.
 */
export function resetConfig(): void {
  _config = {
    ...DEFAULT_CONFIG,
    rpcUrls: [...DEFAULT_CONFIG.rpcUrls],
    horizonUrls: [...DEFAULT_CONFIG.horizonUrls],
    failover: { ...DEFAULT_CONFIG.failover },
  };
  _clients.clear();
  _sorobanPool = null;
  _horizonPool = null;
  _warnedMissingRegistryId = false;
  _warnedBoundaryViolation = false;
  _warnedIndexerKeyInBrowser = false;
  clearIndexerCache();
  _claimCache.clear();
}

/**
 * Execute a Soroban RPC operation against the configured prioritized `rpcUrls`
 * with automatic failover on timeout, HTTP 5xx, HTTP 429, or network errors (#1058).
 */
export async function executeWithRpcFailover<T>(
  operation: (rpcUrl: string, meta: RpcFailoverAttemptMeta) => Promise<T>,
  opts?: RpcFailoverExecuteOptions,
): Promise<T> {
  const pool = getSorobanPool();
  if (!pool) {
    throw new ConfigError("StellarCred is not configured: missing rpcUrl / rpcUrls");
  }
  return pool.execute(operation, opts);
}

/**
 * Execute a Horizon operation against the configured prioritized `horizonUrls`
 * with automatic failover on timeout, HTTP 5xx, HTTP 429, or network errors (#1058).
 */
export async function executeWithHorizonFailover<T>(
  operation: (horizonUrl: string, meta: RpcFailoverAttemptMeta) => Promise<T>,
  opts?: RpcFailoverExecuteOptions,
): Promise<T> {
  const pool = getHorizonPool();
  if (!pool) {
    throw new ConfigError("StellarCred is not configured: missing horizonUrl / horizonUrls");
  }
  return pool.execute(operation, opts);
}

/**
 * Perform an HTTP request against the configured prioritized Horizon nodes
 * with automatic failover on timeout, HTTP 5xx, HTTP 429, or network errors (#1058).
 */
export async function fetchHorizon(path: string, opts?: HorizonFetchOptions): Promise<Response> {
  const pool = getHorizonPool();
  if (!pool) {
    throw new ConfigError("StellarCred is not configured: missing horizonUrl / horizonUrls");
  }
  return fetchWithFailover(pool, path, {
    timeoutMs: _config.requestTimeoutMs,
    ...opts,
  });
}

/** Inspect health and cooldown state of every configured Soroban RPC endpoint. */
export function getRpcHealth(): RpcEndpointHealth[] {
  const pool = getSorobanPool();
  return pool ? pool.getHealthSnapshot() : [];
}

/** Inspect health and cooldown state of every configured Horizon endpoint. */
export function getHorizonHealth(): RpcEndpointHealth[] {
  const pool = getHorizonPool();
  return pool ? pool.getHealthSnapshot() : [];
}

/** Reset health and cooldown state for both Soroban RPC and Horizon failover pools. */
export function resetRpcHealth(): void {
  _sorobanPool?.resetHealth();
  _horizonPool?.resetHealth();
}

/**
 * Reports which required configuration is present, without throwing.
 */
export function healthCheck(): {
  configured: boolean;
  registryId: boolean;
  rpcUrl: boolean;
  networkPassphrase: boolean;
  missing: Array<"registryId" | "rpcUrl" | "networkPassphrase">;
} {
  const registryId = !!_config.registryId;
  const rpcUrl = !!_config.rpcUrl;
  const networkPassphrase = !!_config.networkPassphrase;
  const missing: Array<"registryId" | "rpcUrl" | "networkPassphrase"> = [];
  if (!registryId) missing.push("registryId");
  if (!rpcUrl) missing.push("rpcUrl");
  if (!networkPassphrase) missing.push("networkPassphrase");
  return {
    configured: missing.length === 0,
    registryId,
    rpcUrl,
    networkPassphrase,
    missing,
  };
}

/**
 * Alias for `healthCheck().configured` â€” a quick boolean check.
 */
export function isConfigured(): boolean {
  return healthCheck().configured;
}

let _warnedMissingRegistryId = false;
function warnIfMissingRegistryIdOnce(): void {
  if (_config.registryId || registryOverride()) {
    _warnedMissingRegistryId = false;
    return;
  }
  if (_warnedMissingRegistryId) return;
  const isDevMode =
    typeof process !== "undefined" &&
    (process.env as Record<string, string | undefined>)?.NODE_ENV !== "production";
  if (!isDevMode) return;
  _warnedMissingRegistryId = true;

  console.warn(
    "[StellarCred] hasClaim()/getClaim()/getClaims() called with no `registryId` configured. " +
      "Every check will silently return false/[] until you set STELLARCRED_REGISTRY_ID " +
      "(or NEXT_PUBLIC_PROOF_REGISTRY_ID) or call StellarCred.configure({ registryId }). " +
      "Call StellarCred.healthCheck() to diagnose. This warning only logs in development.",
  );
}

// ---------------------------------------------------------------------------
// Types and Errors
// ---------------------------------------------------------------------------

/** Error thrown when watchClaim times out. */
export class TimeoutError extends Error {
  constructor(message = "Timeout waiting for claim") {
    super(message);
    this.name = "TimeoutError";
  }
}

/**
 * Error thrown when the SDK is missing required configuration (e.g. no
 * `registryId`). Only surfaces when `{ throwOnError: true }` is passed.
 */
export class ConfigError extends Error {
  readonly category: VerificationErrorCategory;
  readonly code: VerificationErrorCode;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly cause?: unknown;

  constructor(
    message = "StellarCred is not configured: missing registryId",
    options: {
      category?: VerificationErrorCategory;
      code?: VerificationErrorCode;
      retryable?: boolean;
      httpStatus?: number;
      cause?: unknown;
    } = {},
  ) {
    super(message);
    this.name = "ConfigError";
    this.category = options.category ?? "configuration_error";
    this.code = options.code ?? "configuration_error";
    this.retryable = options.retryable ?? this.category === "network_error";
    this.httpStatus = options.httpStatus;
    this.cause = options.cause;
  }
}

/**
 * Error thrown when a wallet address is empty or is not a valid Stellar
 * Ed25519 public key.
 */
export class InvalidAddressError extends Error {
  constructor(message = "Invalid Stellar address") {
    super(message);
    this.name = "InvalidAddressError";
  }
}

/**
 * Error thrown when an unrecognized claim type is requested.
 */
export class InvalidClaimTypeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidClaimTypeError";
  }
}

/**
 * Error thrown when an issuer address is invalid.
 */
export class InvalidIssuerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidIssuerError";
  }
}

/**
 * Error thrown when a threshold value is negative or invalid.
 */
export class InvalidThresholdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidThresholdError";
  }
}

/** The credential types StellarCred supports. Matches the contract Symbols. */
export const CLAIM_TYPES = [
  "kyc",
  "age",
  "income",
  "jurisdiction",
  "funds",
  "accreditation",
] as const;

export type ClaimType = (typeof CLAIM_TYPES)[number];

export function isValidClaimType(value: string): value is ClaimType {
  return (CLAIM_TYPES as readonly string[]).includes(value);
}

export function assertValidClaimType(value: string): asserts value is ClaimType {
  if (!isValidClaimType(value)) {
    throw new InvalidClaimTypeError(
      `Invalid claim type. Expected one of: ${CLAIM_TYPES.join(", ")}`,
    );
  }
}

/** Options accepted by hasClaim. */
export interface ClaimOptions {
  minThreshold?: number;
  trustedIssuers?: string[];
  requestTimeoutMs?: number;
  throwOnError?: boolean;
  retryOptions?: RetryOptions;
  dryRun?: DryRunOptions;
  /** Where to read from: the on-chain registry (default) or an indexer. */
  source?: ClaimSource;
  /** Bypass the in-memory claim cache for this read. */
  fresh?: boolean;
}

export interface Claim {
  type: string;
  verifiedAt: number;
  expiry: number;
}

export interface BatchClaimOptions {
  minThresholds?: Partial<Record<ClaimType, number>>;
  trustedIssuers?: string[];
  requestTimeoutMs?: number;
  throwOnError?: boolean;
  retryOptions?: RetryOptions;
  dryRun?: DryRunOptions;
  /** Where to read from: the on-chain registry (default) or an indexer. */
  source?: ClaimSource;
  /** Bypass the in-memory claim cache for these reads. */
  fresh?: boolean;
}

export interface PresetClaim {
  type: ClaimType;
  minThreshold?: number;
}

export interface PresetVerificationResult {
  results: Partial<Record<ClaimType, boolean>>;
  allValid: boolean;
}

export type CredentialFailureReason =
  | "not_verified"
  | "expired"
  | "revoked"
  | "wrong_issuer"
  | "untrusted_issuer"
  | "unmet_threshold";

export interface ProofRecordDetails {
  verifiedAt: number;
  expiry: number;
  revoked: boolean;
  issuer?: string;
  threshold?: number;
  vkVersion: number;
  reason?: string;
}

export interface CredentialStatusResult {
  valid: boolean;
  status:
    | "verified"
    | "rpc_failure"
    | "unsupported"
    | "unavailable"
    | CredentialFailureReason;
  record?: ProofRecordDetails | null;
  error?: string;
  errorCategory?: VerificationErrorCategory;
  errorCode?: VerificationErrorCode;
  cause?: unknown;
}

export type DryRunClaimState = CredentialStatusResult["status"];

export interface DryRunClaimFixture {
  wallet?: string;
  claimType: string;
  state: DryRunClaimState;
  verifiedAt?: number;
  expiry?: number;
  revoked?: boolean;
  issuer?: string;
  threshold?: number;
  vkVersion?: number;
  error?: string;
}

export interface DryRunOptions {
  enabled: true;
  claims: DryRunClaimFixture[];
  nowSeconds?: number;
}


// ---------------------------------------------------------------------------
// Low-level read: ProofRegistry.is_verified via simulation
// ---------------------------------------------------------------------------

type StellarSDK = typeof import("@stellar/stellar-sdk");
let _sdk: Promise<StellarSDK> | null = null;
function getSdk(): Promise<StellarSDK> {
  if (!_sdk) _sdk = import("@stellar/stellar-sdk");
  return _sdk;
}

export async function normalizeAndValidateWallet(wallet: string): Promise<string> {
  const normalized = wallet.trim();

  if (!normalized) {
    throw new InvalidAddressError("Invalid Stellar address: address is empty");
  }

  const { StrKey } = await getSdk();

  if (!StrKey.isValidEd25519PublicKey(normalized)) {
    throw new InvalidAddressError("Invalid Stellar address");
  }

  return normalized;
}

export async function validateIssuer(issuer: string): Promise<string> {
  const normalized = issuer.trim();
  if (!normalized) {
    throw new InvalidIssuerError("Invalid issuer address: address is empty");
  }
  const { StrKey } = await getSdk();
  if (!StrKey.isValidEd25519PublicKey(normalized)) {
    throw new InvalidIssuerError("Invalid issuer address");
  }
  return normalized;
}

export function validateThreshold(minThreshold: number | undefined): void {
  if (minThreshold === undefined) return;
  if (!Number.isInteger(minThreshold) || minThreshold < 0) {
    throw new InvalidThresholdError(
      `Invalid minThreshold: ${minThreshold}. Threshold must be a non-negative integer.`,
    );
  }
}

function dryRunFixtureFor(
  wallet: string,
  claimType: string,
  dryRun?: DryRunOptions,
): DryRunClaimFixture | null {
  if (!dryRun?.enabled) return null;
  const normalizedWallet = wallet.trim();
  return (
    dryRun.claims.find(
      (fixture) =>
        fixture.claimType === claimType &&
        (!fixture.wallet || fixture.wallet.trim() === normalizedWallet),
    ) ?? null
  );
}

function dryRunStatus(
  wallet: string,
  claimType: string,
  opts?: ClaimOptions,
): CredentialStatusResult | null {
  const fixture = dryRunFixtureFor(wallet, claimType, opts?.dryRun);
  if (!fixture) {
    return opts?.dryRun?.enabled
      ? {
          valid: false,
          status: "not_verified",
          record: null,
          error: `Dry-run fixture missing for "${claimType}".`,
        }
      : null;
  }

  const nowSeconds = opts?.dryRun?.nowSeconds ?? Math.floor(Date.now() / 1000);
  const record: ProofRecordDetails = {
    verifiedAt: fixture.verifiedAt ?? nowSeconds,
    expiry:
      fixture.expiry ??
      (fixture.state === "expired" ? nowSeconds - 1 : nowSeconds + 86_400),
    revoked: fixture.revoked ?? fixture.state === "revoked",
    issuer: fixture.issuer,
    threshold: fixture.threshold,
    vkVersion: fixture.vkVersion ?? 1,
  };

  if (fixture.state === "verified") {
    if (record.expiry <= nowSeconds) {
      return {
        valid: false,
        status: "expired",
        record,
        error: `Dry-run credential "${claimType}" is expired.`,
      };
    }
    if (record.revoked) {
      return {
        valid: false,
        status: "revoked",
        record,
        error: `Dry-run credential "${claimType}" is revoked.`,
      };
    }
    if (opts?.trustedIssuers?.length) {
      if (!record.issuer || !opts.trustedIssuers.includes(record.issuer)) {
        return {
          valid: false,
          status: "untrusted_issuer",
          record,
          error: `Dry-run issuer "${record.issuer ?? "unknown"}" is not trusted.`,
        };
      }
    }
    if (opts?.minThreshold !== undefined) {
      const provenThreshold = record.threshold ?? 0;
      if (provenThreshold < opts.minThreshold) {
        return {
          valid: false,
          status: "unmet_threshold",
          record,
          error: `Dry-run threshold (${provenThreshold}) is less than required minimum (${opts.minThreshold}).`,
        };
      }
    }
    return { valid: true, status: "verified", record };
  }

  return {
    valid: false,
    status: fixture.state,
    record:
      fixture.state === "not_verified" || fixture.state === "rpc_failure"
        ? null
        : record,
    error:
      fixture.error ??
      `Dry-run fixture for "${claimType}" returned ${fixture.state}.`,
  };
}

const _clients = new Map<string, Promise<ProofRegistryClient>>();

export function resetClientForTesting(): void {
  _clients.clear();
  _sorobanPool = null;
  _horizonPool = null;
  _sdk = null;
}

/**
 * The ProofRegistry reads the SDK's claim checks make, as a structural type.
 * The generated client satisfies it; so does the in-memory test double in
 * `@stellarcred/sdk/testing`.
 */
export interface ProofRegistryReader {
  is_verified(args: {
    holder: string;
    credential_type: string;
    trusted_issuers?: string[] | null;
  }): Promise<{ result: readonly [boolean, bigint | number, bigint | number] }>;
  check_claim(args: {
    holder: string;
    credential_type: string;
    min_threshold?: bigint | number | null;
    trusted_issuers?: string[] | null;
  }): Promise<{ result: boolean }>;
  get_record(args: { holder: string; credential_type: string }): Promise<{
    result:
      | {
          verified_at: bigint | number;
          expiry: bigint | number;
          revoked: boolean;
          issuer?: string | null;
          threshold?: bigint | number | null;
          vk_version: number;
          reason?: number;
        }
      | null
      | undefined;
  }>;
}

// Kept on globalThis under a registered symbol rather than in a module
// variable: bundlers can give each entry point (`@stellarcred/sdk`,
// `@stellarcred/sdk/testing`) its own copy of this module, notably in CJS
// builds, and an override set through one copy must reach reads made
// through the other.
const REGISTRY_OVERRIDE = Symbol.for("@stellarcred/sdk:proof-registry-override");

interface RegistryOverrideSlot {
  client: ProofRegistryReader | null;
  generation: number;
}

function registryOverrideSlot(): RegistryOverrideSlot {
  const g = globalThis as unknown as Record<symbol, RegistryOverrideSlot | undefined>;
  let slot = g[REGISTRY_OVERRIDE];
  if (!slot) {
    slot = { client: null, generation: 0 };
    g[REGISTRY_OVERRIDE] = slot;
  }
  return slot;
}

let _seenOverrideGeneration = 0;

/** The installed test double, if any. Drops cached claim reads when it changed. */
function registryOverride(): ProofRegistryReader | null {
  const slot = registryOverrideSlot();
  if (slot.generation !== _seenOverrideGeneration) {
    _seenOverrideGeneration = slot.generation;
    _claimCache.clear();
  }
  return slot.client;
}

/**
 * @internal Route every ProofRegistry read to `client` instead of a live RPC
 * client built from `configure()`. Pass `null` to go back to the real client.
 * Used by `@stellarcred/sdk/testing` (`installMockRegistry`); not part of the
 * supported public API.
 */
export function __setProofRegistryClientForTesting(client: ProofRegistryReader | null): void {
  const slot = registryOverrideSlot();
  slot.client = client;
  slot.generation += 1;
}

async function getClientForUrl(
  rpcUrl: string,
  throwOnError = false,
): Promise<ProofRegistryClient | null> {
  const override = registryOverride();
  if (override) return override as unknown as ProofRegistryClient;
  const { registryId, networkPassphrase } = _config;
  if (!registryId) {
    if (throwOnError) {
      throw new ConfigError("StellarCred is not configured: missing registryId");
    }
    return null;
  }

  const key = `${registryId}|${rpcUrl}|${networkPassphrase}`;
  const cached = _clients.get(key);
  if (cached) return cached;

  const pending = Promise.all([getSdk(), import("../../proof-registry/src/index")]).then(
    ([, { Client }]) =>
      new Client({
        networkPassphrase,
        contractId: registryId,
        rpcUrl,
        allowHttp: rpcUrl.startsWith("http://"),
      }),
  );

  _clients.set(key, pending);
  pending.catch(() => {
    _sdk = null;
    if (_clients.get(key) === pending) {
      _clients.delete(key);
    }
  });
  return pending;
}

async function getClient(throwOnError = false): Promise<ProofRegistryClient | null> {
  const override = registryOverride();
  if (override) return override as unknown as ProofRegistryClient;
  const pool = getSorobanPool();
  const activeUrl = pool ? pool.getActiveUrl() : _config.rpcUrl;
  if (!activeUrl) {
    if (throwOnError) {
      throw new ConfigError("StellarCred is not configured: missing rpcUrl / rpcUrls");
    }
    return null;
  }
  return getClientForUrl(activeUrl, throwOnError);
}

/**
 * Execute a ProofRegistry chain read with automatic failover across all
 * configured `rpcUrls` (#1058), per-endpoint timeouts, and retry backoff.
 * Returns `{ configured: false }` when `registryId` or `rpcUrls` is missing
 * and `throwOnError` is false.
 */
async function executeChainRead<T>(
  operation: (client: ProofRegistryClient) => Promise<T>,
  opts: {
    throwOnError: boolean;
    requestTimeoutMs: number;
    retryOptions?: RetryOptions;
  },
): Promise<{ configured: true; value: T } | { configured: false }> {
  const override = registryOverride();
  if (override) {
    const value = await withRetry(
      () =>
        withRequestTimeout(
          () => operation(override as unknown as ProofRegistryClient),
          opts.requestTimeoutMs,
        ),
      opts.retryOptions,
    );
    return { configured: true, value };
  }

  if (!_config.registryId) {
    if (opts.throwOnError) {
      throw new ConfigError("StellarCred is not configured: missing registryId");
    }
    return { configured: false };
  }

  const pool = getSorobanPool();
  if (!pool) {
    if (opts.throwOnError) {
      throw new ConfigError("StellarCred is not configured: missing rpcUrl / rpcUrls");
    }
    return { configured: false };
  }

  const value = await withRetry(
    ({ signal }) =>
      pool.execute(
        async (rpcUrl) => {
          const client = await getClientForUrl(rpcUrl, opts.throwOnError);
          if (!client) {
            throw new ConfigError("StellarCred is not configured: missing registryId");
          }
          return withRequestTimeout(() => operation(client), opts.requestTimeoutMs);
        },
        { signal },
      ),
    opts.retryOptions,
  );
  return { configured: true, value };
}

async function fanOut<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
  warmChain = true,
): Promise<R[]> {
  // Indexer-only reads never touch ProofRegistry, so skip building a client
  // they would not use.
  if (warmChain) await getClient().catch(() => null);
  return Promise.all(items.map(fn));
}

function isRetryable(error: any): boolean {
  if (error instanceof VerificationError || error instanceof TransactionSubmissionError) {
    return error.retryable;
  }
  if (
    error instanceof ConfigError ||
    error instanceof InvalidAddressError ||
    error instanceof InvalidClaimTypeError ||
    error instanceof InvalidIssuerError ||
    error instanceof InvalidThresholdError
  ) {
    return false;
  }
  // Transient RPC/transport failures: HTTP 429/5xx, network timeouts, and
  // unknown error shapes that are not obviously terminal.
  if (error instanceof RpcError) {
    if (error.contractError) return error.contractError.isRetryable();
    const status = error.status;
    if (status === undefined) return true;
    if (status === 429 || (status >= 500 && status < 600)) return true;
    return false;
  }
  if (error instanceof ContractError) {
    return error.isRetryable();
  }
  if (error && typeof error.message === "string") {
    const msg = error.message.toLowerCase();
    if (
      msg.includes("invalid argument") ||
      msg.includes("bad request") ||
      msg.includes("not found") ||
      msg.includes("parse error")
    ) {
      return false;
    }
  }
  return true;
}

class ReadTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`RPC read timed out after ${timeoutMs}ms`);
    this.name = "ReadTimeoutError";
  }
}

/**
 * Classification of a failure reason for submission paths that want to
 * display or branch on *why* a transient failure happened (rate-limited vs.
 * server error vs. network timeout) without parsing status codes themselves.
 */
export type TransientFailureKind =
  | { kind: "rate_limited"; statusCode: number; retryAfterMs?: number }
  | { kind: "server_error"; statusCode: number }
  | {
      kind: "network_error";
      message: string;
      category: "network_error";
      code: VerificationErrorCode;
    };

/**
 * Inspect a thrown error from a submission or RPC path and return a structured
 * transient-failure descriptor when the error is retryable. Returns null for
 * non-retryable errors (configuration, validation, terminal contract panics).
 */
export function classifyTransientFailure(error: unknown): TransientFailureKind | null {
  if (!isRetryable(error)) return null;
  const normalized = classifyVerificationError(error, {
    fallbackCategory: "network_error",
    fallbackCode: "network_error",
  });

  if (error instanceof RpcError) {
    const status = error.status;
    if (status === 429) {
      return { kind: "rate_limited", statusCode: 429 };
    }
    if (status !== undefined && status >= 500 && status < 600) {
      return { kind: "server_error", statusCode: status };
    }
    // An unknown/unset RpcError still counts as transient.
    return {
      kind: "network_error",
      message: normalized.message,
      category: "network_error",
      code: normalized.code,
    };
  }

  if (error instanceof ContractError) {
    if (error.code === ContractErrorCode.SubmissionsPaused) {
      return { kind: "server_error", statusCode: 503 };
    }
    return null;
  }

  if (normalized.code === ContractErrorCode.SubmissionsPaused) {
    return { kind: "server_error", statusCode: 503 };
  }

  return {
    kind: "network_error",
    message: normalized.message,
    category: "network_error",
    code: normalized.code,
  };
}

function withRequestTimeout<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new ReadTimeoutError(timeoutMs)), timeoutMs);
  });

  return Promise.race([Promise.resolve().then(operation), timeout]).finally(() =>
    clearTimeout(timeoutId),
  );
}

export interface NormalizedRpcErrorOptions {
  /** Human-readable summary of what failed. */
  message: string;
  /** Original thrown value, if any. */
  cause?: unknown;
  /** HTTP status when the RPC responded with an error status. */
  status?: number;
  /** Parsed contract error when the failure was a contract panic. */
  contractError?: ContractError;
}

/**
 * Normalize an arbitrary thrown value from an RPC/submission path into an
 * actionable {@link RpcError} with a stable `name`, optional `status`, and an
 * optional parsed `contractError` with a numeric `code` and
 * `friendlyMessage`.
 *
 * Callers that want a code/message union should still inspect `contractError`
 * (for contract panics) or `status` (for transport errors).
 */
export function normalizeRpcError(raw: unknown, opts: NormalizedRpcErrorOptions): RpcError {
  let contractError: ContractError | undefined;
  let status: number | undefined;

  if (raw instanceof RpcError) {
    contractError = raw.contractError;
    status = raw.status;
  } else if (raw instanceof ContractError) {
    contractError = raw;
  } else if (typeof raw === "string") {
    contractError = parseContractError(raw) ?? undefined;
  } else if (raw && typeof raw === "object") {
    const candidate = raw as Record<string, unknown>;
    if (typeof candidate.message === "string") {
      contractError = parseContractError(candidate.message) ?? undefined;
    }
    if (typeof candidate.status === "number") status = candidate.status;
  }

  if (opts.status !== undefined) status = opts.status;
  if (contractError && !opts.contractError) opts.contractError = contractError;

  return new RpcError(opts.message, {
    cause: opts.cause ?? raw,
    status,
    contractError: opts.contractError,
  });
}

/**
 * Run `operation`, retrying transient failures (HTTP 429/5xx, timeouts,
 * network errors) with jittered exponential backoff (#1056). Terminal errors
 * such as invalid input, 4xx responses and contract panics are thrown at once.
 *
 * Retries stop at the first of: `retries` reached, a terminal error, the
 * `maxElapsedMs` budget, or `signal` aborting. Delays default to full jitter
 * over the exponential curve from `baseDelayMs` to `maxDelayMs`; see
 * {@link RetryOptions}.
 */
export async function withRetry<T>(
  operation: (context: RetryContext) => Promise<T>,
  opts?: RetryOptions,
): Promise<T> {
  if (opts) assertValidRetryConfig(opts);
  const retries = opts?.retries ?? _config.retries;
  const baseDelayMs = opts?.baseDelayMs ?? _config.baseDelayMs;
  const maxDelayMs = opts?.maxDelayMs ?? _config.maxDelayMs;
  const maxElapsedMs = opts?.maxElapsedMs ?? _config.maxElapsedMs;
  const jitter = resolveJitter(opts?.jitter ?? _config.jitter);
  const signal = opts?.signal;
  const startedAt = Date.now();

  let attempt = 0;
  let previousDelayMs = 0;
  while (true) {
    if (signal?.aborted) throw abortReason(signal);
    try {
      return await operation({ attempt, signal });
    } catch (error: unknown) {
      // An abort is the caller's decision, not a transient failure: never retry it.
      if (signal?.aborted) throw abortReason(signal);
      if (attempt >= retries || !isRetryable(error)) {
        throw error;
      }
      const delayMs = computeBackoffDelay(attempt + 1, previousDelayMs, {
        baseDelayMs,
        maxDelayMs,
        jitter,
      });
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs + delayMs > maxElapsedMs) {
        throw error;
      }
      attempt++;
      previousDelayMs = delayMs;
      if (opts?.onRetry) {
        try {
          opts.onRetry({ attempt, delayMs, error, elapsedMs });
        } catch {
          // A failing logging hook must not change retry behaviour.
        }
      }
      await sleep(delayMs, signal);
    }
  }
}

// ---------------------------------------------------------------------------
// Low-level read: optional indexer fast path (#613)
//
// Everything below is opt-in. `source: "chain"` (the default) never reaches
// this code, so the trust-minimised path is byte-for-byte what it was before.
// ---------------------------------------------------------------------------

interface IndexerCacheEntry {
  fetchedAt: number;
  rows: Promise<IndexerClaimRow[]>;
}

/**
 * Short-lived per-wallet memo of indexer rows. A `getClaims`/`hasClaims`
 * fan-out asks for N credential types but the indexer returns them all in one
 * response, so without this a single `getClaims` call would issue six
 * identical HTTP requests. Chain reads never touch this cache.
 */
const _indexerCache = new Map<string, IndexerCacheEntry>();

export function clearIndexerCache(): void {
  _indexerCache.clear();
}

/**
 * @internal — test-only hook mirroring {@link resetClientForTesting}.
 */
export function resetIndexerForTesting(): void {
  clearIndexerCache();
  _warnedMissingIndexerUrl = false;
  _warnedIndexerDrift = false;
}

let _warnedMissingIndexerUrl = false;
function warnIfMissingIndexerUrlOnce(): void {
  if (_config.indexerUrl) {
    _warnedMissingIndexerUrl = false;
    return;
  }
  if (_warnedMissingIndexerUrl || !isDev()) return;
  _warnedMissingIndexerUrl = true;

  console.warn(
    '[StellarCred] A claim read used `source: "indexer"` or "indexer-verified" ' +
      "but no `indexerUrl` is configured, so it fell back to returning " +
      "false/null. Set STELLARCRED_INDEXER_URL (or NEXT_PUBLIC_INDEXER_URL) or call " +
      "StellarCred.configure({ indexerUrl }). This warning only logs in development.",
  );
}

let _warnedIndexerDrift = false;
/**
 * Fires when `source: "indexer-verified"` finds the indexer and the chain
 * disagree. Surfacing this is the entire point of the mode, so unlike the
 * configuration warnings it is NOT gated on development mode — an operator
 * whose indexer has drifted needs to see it in production. Still rate-limited
 * to once per process.
 */
function warnOnIndexerDrift(
  claimType: string,
  indexerValid: boolean | null,
  chainValid: boolean | null,
): void {
  if (indexerValid === null || chainValid === null) return;
  if (indexerValid === chainValid) return;
  if (_warnedIndexerDrift) return;
  _warnedIndexerDrift = true;

  console.warn(
    `[StellarCred] Indexer disagreed with the chain for claim "${claimType}": ` +
      `indexer said ${indexerValid}, ProofRegistry said ${chainValid}. The chain ` +
      "result was used. This usually means the indexer is lagging or stale — " +
      "check its /health endpoint for ledger lag. This warning logs once per process.",
  );
}

async function readIndexerRows(
  wallet: string,
  throwOnError: boolean,
  requestTimeoutMs: number,
  retryOptions?: RetryOptions,
): Promise<IndexerClaimRow[] | null> {
  const { indexerUrl, indexerApiKey, indexerCacheMs } = _config;

  if (!indexerUrl) {
    if (throwOnError) {
      throw new ConfigError("StellarCred is not configured for indexer reads: missing indexerUrl");
    }
    warnIfMissingIndexerUrlOnce();
    return null;
  }

  const key = `${indexerUrl}|${wallet}`;
  const cached = _indexerCache.get(key);
  let pending: Promise<IndexerClaimRow[]>;

  if (cached && Date.now() - cached.fetchedAt < indexerCacheMs) {
    pending = cached.rows;
  } else {
    pending = withRequestTimeout(
      () =>
        withRetry(
          () =>
            fetchWalletClaims(wallet, {
              indexerUrl,
              apiKey: indexerApiKey,
            }),
          retryOptions,
        ),
      requestTimeoutMs,
    ).catch((err) => {
      // Never let a rejected promise linger in the cache and poison later reads.
      _indexerCache.delete(key);
      throw err;
    });
    if (indexerCacheMs > 0) {
      _indexerCache.set(key, { fetchedAt: Date.now(), rows: pending });
    }
  }

  try {
    return await pending;
  } catch (err) {
    if (throwOnError) {
      if (err instanceof ConfigError) throw err;
      if (err instanceof IndexerError) throw err;
      const normalized = classifyVerificationError(err, {
        fallbackCategory: "network_error",
        fallbackCode: "indexer_read_failed",
      });
      throw new IndexerError(normalized.message, {
        cause: err,
        status: normalized.httpStatus,
        code: normalized.code,
      });
    }
    return null;
  }
}

async function readIsVerifiedFromIndexer(
  wallet: string,
  claimType: string,
  trustedIssuers?: string[],
  throwOnError = false,
  requestTimeoutMs = _config.requestTimeoutMs,
  retryOptions?: RetryOptions,
): Promise<{ valid: boolean; verifiedAt: number; expiry: number } | null> {
  const rows = await readIndexerRows(wallet, throwOnError, requestTimeoutMs, retryOptions);
  if (!rows) return null;

  const row = findClaimRow(rows, claimType);
  // Mirrors the contract's `(false, 0, 0)` for "never submitted" so callers can
  // still distinguish that from "submitted but no longer valid".
  if (!row) return { valid: false, verifiedAt: 0, expiry: 0 };

  return {
    valid: evaluateClaimRow(row, {
      trustedIssuers,
      nowSeconds: Math.floor(Date.now() / 1000),
    }),
    verifiedAt: row.verified_at,
    expiry: row.expiry,
  };
}

async function readCheckClaimFromIndexer(
  wallet: string,
  claimType: string,
  minThreshold: number,
  trustedIssuers?: string[],
  throwOnError = false,
  requestTimeoutMs = _config.requestTimeoutMs,
  retryOptions?: RetryOptions,
): Promise<boolean | null> {
  const rows = await readIndexerRows(wallet, throwOnError, requestTimeoutMs, retryOptions);
  // null = the read failed (fail-soft), as opposed to a definitive `false`.
  if (!rows) return null;

  const row = findClaimRow(rows, claimType);
  if (!row) return false;

  return evaluateClaimRow(row, {
    trustedIssuers,
    minThreshold,
    nowSeconds: Math.floor(Date.now() / 1000),
  });
}

async function readIsVerified(
  wallet: string,
  claimType: string,
  trustedIssuers?: string[],
  throwOnError = false,
  requestTimeoutMs = _config.requestTimeoutMs,
  retryOptions?: RetryOptions,
  source: ClaimSource = "chain",
): Promise<{ valid: boolean; verifiedAt: number; expiry: number } | null> {
  if (source === "chain") {
    return readIsVerifiedFromChain(
      wallet,
      claimType,
      trustedIssuers,
      throwOnError,
      requestTimeoutMs,
      retryOptions,
    );
  }

  const fromIndexer = await readIsVerifiedFromIndexer(
    wallet,
    claimType,
    trustedIssuers,
    // A failed indexer read must not abort an indexer-verified read: the chain
    // is authoritative anyway, so only surface errors for pure "indexer".
    source === "indexer" ? throwOnError : false,
    requestTimeoutMs,
    retryOptions,
  );

  if (source === "indexer") return fromIndexer;

  const fromChain = await readIsVerifiedFromChain(
    wallet,
    claimType,
    trustedIssuers,
    throwOnError,
    requestTimeoutMs,
    retryOptions,
  );
  warnOnIndexerDrift(claimType, fromIndexer?.valid ?? null, fromChain?.valid ?? null);
  return fromChain;
}

async function readCheckClaim(
  wallet: string,
  claimType: string,
  minThreshold: number,
  trustedIssuers?: string[],
  throwOnError = false,
  requestTimeoutMs = _config.requestTimeoutMs,
  retryOptions?: RetryOptions,
  source: ClaimSource = "chain",
): Promise<boolean | null> {
  if (source === "chain") {
    return readCheckClaimFromChain(
      wallet,
      claimType,
      minThreshold,
      trustedIssuers,
      throwOnError,
      requestTimeoutMs,
      retryOptions,
    );
  }

  const fromIndexer = await readCheckClaimFromIndexer(
    wallet,
    claimType,
    minThreshold,
    trustedIssuers,
    source === "indexer" ? throwOnError : false,
    requestTimeoutMs,
    retryOptions,
  );

  if (source === "indexer") return fromIndexer;

  const fromChain = await readCheckClaimFromChain(
    wallet,
    claimType,
    minThreshold,
    trustedIssuers,
    throwOnError,
    requestTimeoutMs,
    retryOptions,
  );
  warnOnIndexerDrift(claimType, fromIndexer, fromChain);
  return fromChain;
}

async function readIsVerifiedFromChain(
  wallet: string,
  claimType: string,
  trustedIssuers?: string[],
  throwOnError = false,
  requestTimeoutMs = _config.requestTimeoutMs,
  retryOptions?: RetryOptions,
): Promise<{ valid: boolean; verifiedAt: number; expiry: number } | null> {
  try {
    const outcome = await executeChainRead(
      (client) =>
        client.is_verified({
          holder: wallet,
          credential_type: claimType,
          trusted_issuers: trustedIssuers,
        }),
      { throwOnError, requestTimeoutMs, retryOptions },
    );
    if (!outcome.configured) return null;
    const { result } = outcome.value;
    if (!result) return null;
    const [valid, verifiedAt, expiry] = result;
    return { valid, verifiedAt: Number(verifiedAt), expiry: Number(expiry) };
  } catch (err) {
    if (throwOnError) {
      if (err instanceof ConfigError) throw err;
      throw new RpcError("is_verified RPC failed", {
        cause: err,
      });
    }
    return null;
  }
}

async function readCheckClaimFromChain(
  wallet: string,
  claimType: string,
  minThreshold: number,
  trustedIssuers?: string[],
  throwOnError = false,
  requestTimeoutMs = _config.requestTimeoutMs,
  retryOptions?: RetryOptions,
): Promise<boolean | null> {
  try {
    const outcome = await executeChainRead(
      (client) =>
        client.check_claim({
          holder: wallet,
          credential_type: claimType,
          min_threshold: BigInt(minThreshold),
          trusted_issuers: trustedIssuers,
        }),
      { throwOnError, requestTimeoutMs, retryOptions },
    );
    // null = unconfigured or failed (fail-soft), as opposed to a definitive `false`.
    if (!outcome.configured) return null;
    const { result } = outcome.value;
    return typeof result === "boolean" ? result : null;
  } catch (err) {
    if (throwOnError) {
      if (err instanceof ConfigError) throw err;
      throw new RpcError("check_claim RPC failed", {
        cause: err,
      });
    }
    return null;
  }
}

export interface RecordFetchOutcome {
  record: ProofRecordDetails | null;
  unavailable: boolean;
  error?: unknown;
}

async function readRecordWithStatus(
  wallet: string,
  claimType: string,
  throwOnError = false,
  requestTimeoutMs = _config.requestTimeoutMs,
  retryOptions?: RetryOptions,
): Promise<RecordFetchOutcome> {
  try {
    const outcome = await executeChainRead(
      (client) =>
        client.get_record({
          holder: wallet,
          credential_type: claimType,
        }),
      { throwOnError, requestTimeoutMs, retryOptions },
    );
    if (!outcome.configured) {
      const err = new ConfigError("StellarCred is not configured: missing registryId");
      return { record: null, unavailable: true, error: err };
    }
    const { result } = outcome.value;
    if (!result) return { record: null, unavailable: false };
    const reasonMap: Record<number, string> = {
      0: "expired",
      1: "superseded",
      2: "fraud",
      3: "user_request",
      4: "other",
    };
    return {
      record: {
        verifiedAt: Number(result.verified_at),
        expiry: Number(result.expiry),
        revoked: Boolean(result.revoked),
        issuer: result.issuer ? String(result.issuer) : undefined,
        threshold:
          result.threshold !== undefined && result.threshold !== null
            ? Number(result.threshold)
            : undefined,
        vkVersion: Number(result.vk_version),
        reason:
          result.reason !== undefined ? reasonMap[Number(result.reason)] || "other" : undefined,
      },
      unavailable: false,
    };
  } catch (err) {
    if (throwOnError) {
      if (err instanceof ConfigError) throw err;
      throw new RpcError("get_record RPC failed", {
        cause: err,
      });
    }
    return { record: null, unavailable: true, error: err };
  }
}

async function readRecord(
  wallet: string,
  claimType: string,
  throwOnError = false,
  requestTimeoutMs = _config.requestTimeoutMs,
  retryOptions?: RetryOptions,
): Promise<ProofRecordDetails | null> {
  const outcome = await readRecordWithStatus(
    wallet,
    claimType,
    throwOnError,
    requestTimeoutMs,
    retryOptions,
  );
  return outcome.record;
}

// ---------------------------------------------------------------------------
// Opt-in claim cache (see SDKConfig.claimCache)
// ---------------------------------------------------------------------------

type IsVerifiedResult = { valid: boolean; verifiedAt: number; expiry: number };

const copyOf = <T>(value: T): T =>
  value !== null && typeof value === "object" ? ({ ...value } as T) : value;

/**
 * Runs `read` through the claim cache when it is enabled. Only non-null
 * results are stored: `null` is how the low-level reads report a fail-soft
 * error or missing configuration, and caching that would turn a transient RPC
 * blip into a 30-second false negative. Thrown errors propagate uncached.
 */
async function cachedRead<T extends IsVerifiedResult | boolean>(
  key: ClaimCacheKey,
  fresh: boolean | undefined,
  read: () => Promise<T | null>,
  credentialExpiryMs?: (value: T) => number | undefined,
): Promise<T | null> {
  const { claimCache, claimCacheTtlMs, claimCacheMaxEntries } = _config;
  if (!claimCache) return read();
  // Installing or removing a test registry invalidates what was cached.
  registryOverride();

  const k = claimCacheKey(key);
  if (!fresh) {
    const hit = _claimCache.get<T>(k);
    // Copies, so a caller mutating a returned record cannot poison the cache.
    if (hit) return copyOf(hit.value);
  }

  const generation = _claimCache.generation;
  const value = await read();
  if (value !== null) {
    const now = Date.now();
    let expiresAt = now + claimCacheTtlMs;
    const cap = credentialExpiryMs?.(value);
    if (cap !== undefined) expiresAt = Math.min(expiresAt, cap);
    _claimCache.set(k, key, copyOf(value), expiresAt, claimCacheMaxEntries, generation, now);
  }
  return value;
}

/** A cached `valid: true` must not outlive the credential itself. */
const isVerifiedExpiryMs = (r: IsVerifiedResult): number | undefined =>
  r.valid && r.expiry > 0 ? r.expiry * 1000 : undefined;

function readIsVerifiedCached(
  wallet: string,
  claimType: string,
  opts: Pick<
    ClaimOptions,
    "trustedIssuers" | "requestTimeoutMs" | "retryOptions" | "source" | "fresh"
  > & { throwOnError: boolean },
): Promise<IsVerifiedResult | null> {
  return cachedRead<IsVerifiedResult>(
    { wallet, claimType, trustedIssuers: opts.trustedIssuers, source: opts.source ?? "chain" },
    opts.fresh,
    () =>
      readIsVerified(
        wallet,
        claimType,
        opts.trustedIssuers,
        opts.throwOnError,
        opts.requestTimeoutMs,
        opts.retryOptions,
        opts.source,
      ),
    isVerifiedExpiryMs,
  );
}

async function readCheckClaimCached(
  wallet: string,
  claimType: string,
  minThreshold: number,
  opts: Pick<
    ClaimOptions,
    "trustedIssuers" | "requestTimeoutMs" | "retryOptions" | "source" | "fresh"
  > & { throwOnError: boolean },
): Promise<boolean> {
  const result = await cachedRead<boolean>(
    {
      wallet,
      claimType,
      minThreshold,
      trustedIssuers: opts.trustedIssuers,
      source: opts.source ?? "chain",
    },
    opts.fresh,
    () =>
      readCheckClaim(
        wallet,
        claimType,
        minThreshold,
        opts.trustedIssuers,
        opts.throwOnError,
        opts.requestTimeoutMs,
        opts.retryOptions,
        opts.source,
      ),
  );
  return result ?? false;
}

/**
 * Drops cached claim reads for `wallet` — every credential type, or only
 * `credentialType` when given. Call it after a submission you know about
 * (a proof was just verified or revoked) so the next read goes to the chain.
 * Also drops the wallet's short-lived indexer rows. Returns how many cached
 * claim reads were removed; a no-op when `claimCache` is off.
 *
 * A read that was already in flight when this is called is not cached.
 */
export function invalidateClaimCache(wallet: string, credentialType?: string): number {
  const normalized = wallet.trim();
  for (const key of Array.from(_indexerCache.keys())) {
    if (key.endsWith(`|${normalized}`)) _indexerCache.delete(key);
  }
  return _claimCache.invalidate(normalized, credentialType);
}

/** Empties the claim cache for every wallet. */
export function clearClaimCache(): void {
  _claimCache.clear();
}

/**
 * Number of entries the claim cache holds (diagnostics and tests). Expired
 * entries are dropped lazily, so this can include some that would miss.
 */
export function getClaimCacheSize(): number {
  return _claimCache.size;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Returns `true` if `wallet` has a currently-valid, unexpired proof of
 * `claimType` in the StellarCred ProofRegistry.
 */
export async function hasClaim(
  wallet: string,
  claimType: string,
  opts?: ClaimOptions,
): Promise<boolean> {
  const throwOnError = opts?.throwOnError === true;

  if (opts?.dryRun?.enabled) {
    if (opts?.minThreshold !== undefined) {
      validateThreshold(opts.minThreshold);
    }
    const result = dryRunStatus(wallet, claimType, opts);
    if (result?.status === "rpc_failure" && throwOnError) {
      throw new RpcError(result.error ?? "Dry-run RPC failure");
    }
    return result?.valid === true;
  }

  warnIfMissingRegistryIdOnce();

  let normalizedWallet: string;
  try {
    normalizedWallet = await normalizeAndValidateWallet(wallet);
  } catch (err) {
    if (err instanceof InvalidAddressError) {
      if (throwOnError) throw err;
      return false;
    }
    if (throwOnError) {
      throw new RpcError("Failed to validate Stellar address", { cause: err });
    }
    return false;
  }

  const readOpts = {
    trustedIssuers: opts?.trustedIssuers,
    throwOnError,
    requestTimeoutMs: opts?.requestTimeoutMs,
    retryOptions: opts?.retryOptions,
    source: opts?.source,
    fresh: opts?.fresh,
  };

  if (opts?.minThreshold !== undefined) {
    validateThreshold(opts.minThreshold);
    return readCheckClaimCached(normalizedWallet, claimType, opts.minThreshold, readOpts);
  }

  const r = await readIsVerifiedCached(normalizedWallet, claimType, readOpts);
  return !!r && r.valid;
}

/**
 * Returns the full claim record (valid, verifiedAt, expiry) for a wallet and
 * credential type, or `null` if the wallet has no current proof of that type.
 */
export async function getClaim(
  wallet: string,
  claimType: string,
  opts?: Pick<
    ClaimOptions,
    | "trustedIssuers"
    | "requestTimeoutMs"
    | "throwOnError"
    | "retryOptions"
    | "dryRun"
    | "source"
    | "fresh"
  >,
): Promise<{ valid: boolean; verifiedAt: number; expiry: number } | null> {
  if (opts && "dryRun" in opts && opts.dryRun?.enabled) {
    const result = dryRunStatus(wallet, claimType, opts as ClaimOptions);
    return result?.valid && result.record
      ? {
          valid: true,
          verifiedAt: result.record.verifiedAt,
          expiry: result.record.expiry,
        }
      : null;
  }

  warnIfMissingRegistryIdOnce();

  let normalizedWallet: string;
  try {
    normalizedWallet = await normalizeAndValidateWallet(wallet);
  } catch (err) {
    if (opts?.throwOnError && err instanceof InvalidAddressError) throw err;
    return null;
  }

  const r = await readIsVerifiedCached(normalizedWallet, claimType, {
    trustedIssuers: opts?.trustedIssuers,
    throwOnError: opts?.throwOnError === true,
    requestTimeoutMs: opts?.requestTimeoutMs,
    retryOptions: opts?.retryOptions,
    source: opts?.source,
    fresh: opts?.fresh,
  });
  return r && r.valid ? r : null;
}

/**
 * Returns the raw stored ProofRecord details (verifiedAt, expiry, revoked, issuer,
 * threshold, vkVersion) from ProofRegistry, or null if no record exists.
 */
export async function getClaimRecord(
  wallet: string,
  claimType: string,
  opts?: Pick<
    ClaimOptions,
    "requestTimeoutMs" | "throwOnError" | "retryOptions" | "dryRun" | "source" | "fresh"
  >,
): Promise<ProofRecordDetails | null> {
  if (opts && "dryRun" in opts && opts.dryRun?.enabled) {
    return dryRunStatus(wallet, claimType, opts as ClaimOptions)?.record ?? null;
  }

  warnIfMissingRegistryIdOnce();

  let normalizedWallet: string;
  try {
    normalizedWallet = await normalizeAndValidateWallet(wallet);
  } catch (err) {
    if (opts?.throwOnError && err instanceof InvalidAddressError) throw err;
    return null;
  }

  return readRecord(
    normalizedWallet,
    claimType,
    opts?.throwOnError === true,
    opts?.requestTimeoutMs,
    opts?.retryOptions,
  );
}

/**
 * Inspects a wallet's credential claim on-chain and returns a detailed status result,
 * evaluating failure states: "not_verified", "expired", "revoked", "wrong_issuer",
 * "unmet_threshold", "unsupported", "unavailable", or "verified".
 */
export async function checkClaimStatus(
  wallet: string,
  claimType: string,
  opts?: ClaimOptions,
): Promise<CredentialStatusResult> {
  const throwOnError = opts?.throwOnError === true;

  if (opts?.dryRun?.enabled) {
    if (opts?.minThreshold !== undefined) {
      validateThreshold(opts.minThreshold);
    }
    const result = dryRunStatus(wallet, claimType, opts);
    if (result?.status === "rpc_failure" && throwOnError) {
      throw new RpcError(result.error ?? "Dry-run RPC failure");
    }
    return (
      result ?? {
        valid: false,
        status: "not_verified",
        record: null,
        error: `Dry-run fixture missing for "${claimType}".`,
      }
    );
  }

  warnIfMissingRegistryIdOnce();

  let normalizedWallet: string;
  try {
    normalizedWallet = await normalizeAndValidateWallet(wallet);
  } catch (err) {
    if (err instanceof InvalidAddressError) {
      if (throwOnError) throw err;
      return {
        valid: false,
        status: "not_verified",
        record: null,
        error: safeVerificationMessage("invalid_input", "invalid_address"),
        errorCategory: "invalid_input",
        errorCode: "invalid_address",
      };
    }
    if (throwOnError) {
      throw new RpcError("Failed to validate Stellar address", { cause: err });
    }
    const error = classifyVerificationError(err, {
      fallbackCategory: "network_error",
      fallbackCode: "address_validation_failed",
    });
    return {
      valid: false,
      status: "not_verified",
      record: null,
      error: error.message,
      errorCategory: error.category,
      errorCode: error.code,
    };
  }

  if (!isValidClaimType(claimType)) {
    if (throwOnError) {
      throw new InvalidClaimTypeError(
        `Invalid claim type. Expected one of: ${CLAIM_TYPES.join(", ")}`,
      );
    }
    return {
      valid: false,
      status: "unsupported",
      record: null,
      error: safeVerificationMessage("unsupported_credential", "unsupported_credential"),
      errorCategory: "unsupported_credential",
      errorCode: "unsupported_credential",
    };
  }

  if (opts?.minThreshold !== undefined) {
    try {
      validateThreshold(opts.minThreshold);
    } catch (err) {
      if (throwOnError) throw err;
      const error = classifyVerificationError(err, {
        fallbackCategory: "invalid_input",
        fallbackCode: "invalid_threshold",
      });
      return {
        valid: false,
        status: "unsupported",
        record: null,
        error: error.message,
        errorCategory: error.category,
        errorCode: error.code,
      };
    }
  }

  const {
    record,
    unavailable,
    error: readError,
  } = await readRecordWithStatus(
    normalizedWallet,
    claimType,
    throwOnError,
    opts?.requestTimeoutMs,
    opts?.retryOptions,
  );

  if (unavailable) {
    const error = classifyVerificationError(readError, {
      fallbackCategory: "network_error",
      fallbackCode: "claim_read_failed",
    });
    return {
      valid: false,
      status: "unavailable",
      record: null,
      error: error.message,
      errorCategory: error.category,
      errorCode: error.code,
      cause: readError,
    };
  }

  if (!record) {
    return {
      valid: false,
      status: "not_verified",
      record: null,
      error: safeVerificationMessage("policy_rejection", "proof_not_found"),
      errorCategory: "policy_rejection",
      errorCode: "proof_not_found",
    };
  }

  if (record.revoked) {
    return {
      valid: false,
      status: "revoked",
      record,
      error: safeVerificationMessage("policy_rejection", "proof_revoked"),
      errorCategory: "policy_rejection",
      errorCode: "proof_revoked",
    };
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (record.expiry <= nowSeconds) {
    return {
      valid: false,
      status: "expired",
      record,
      error: safeVerificationMessage("expired_proof", "expired_proof"),
      errorCategory: "expired_proof",
      errorCode: "expired_proof",
    };
  }

  if (opts?.trustedIssuers && opts.trustedIssuers.length > 0) {
    if (!record.issuer || !opts.trustedIssuers.includes(record.issuer)) {
      return {
        valid: false,
        status: "wrong_issuer",
        record,
        error: safeVerificationMessage("policy_rejection", "issuer_not_trusted"),
        errorCategory: "policy_rejection",
        errorCode: "issuer_not_trusted",
      };
    }
  }

  if (opts?.minThreshold !== undefined) {
    const proventhreshold = record.threshold ?? 0;
    if (proventhreshold < opts.minThreshold) {
      return {
        valid: false,
        status: "unmet_threshold",
        record,
        error: safeVerificationMessage("policy_rejection", "threshold_not_met"),
        errorCategory: "policy_rejection",
        errorCode: "threshold_not_met",
      };
    }
  }

  return {
    valid: true,
    status: "verified",
    record,
  };
}

// ---------------------------------------------------------------------------
// Typed claim-read outcomes (issue #979)
//
// Protocols need to distinguish a claim that is absent from a claim that
// cannot be checked because the RPC, contract, or network is unavailable.
// Mapping transport failures to `false` (the fail-soft default of `hasClaim`)
// can incorrectly deny valid users, while treating them as `true` would violate
// the security model. The functions below expose a detailed, typed result.
// ---------------------------------------------------------------------------

/**
 * Typed outcome of a single claim read.
 *
 * - `"verified"`     â€” the wallet holds a currently-valid, unexpired proof.
 * - `"not_verified"` â€” the wallet has no (or an invalid) proof; the check
 *                      completed successfully.
 * - `"expired"`      â€” a proof exists but has expired.
 * - `"unsupported"`  â€” the claim type is not recognised, or the read could
 *                      not be performed because of invalid input.
 * - `"unavailable"`  â€” the RPC, contract, or network is unavailable, so the
 *                      claim could not be checked at all.
 */
export type ClaimReadOutcome =
  "verified" | "not_verified" | "expired" | "unsupported" | "unavailable";

/** Backwards-friendly alias. */
export type ClaimOutcome = ClaimReadOutcome;
export type ClaimReadStatus = ClaimReadOutcome;
export type ClaimStatus = ClaimReadOutcome;

export interface ClaimReadResult {
  /** Typed outcome of the read. */
  outcome: ClaimReadOutcome;
  /** Backwards-friendly alias for `outcome`. */
  status: ClaimReadOutcome;
  /** Whether the claim is currently valid. */
  valid: boolean;
  verifiedAt?: number;
  expiry?: number;
  record?: ProofRecordDetails | null;
  /** Safe display message; never contains raw transport or credential data. */
  error?: string;
  /** Typed failure category for programmatic recovery. */
  errorCategory?: VerificationErrorCategory;
  /** Stable diagnostic identifier preserved from the original failure. */
  errorCode?: VerificationErrorCode;
}

/** Backwards-friendly alias for the detailed read result type. */
export type ClaimReadOutcomeResult = ClaimReadResult;

async function _performClaimRead(
  wallet: string,
  claimType: string,
  opts?: ClaimOptions,
): Promise<ClaimReadResult> {
  const throwOnError = opts?.throwOnError === true;

  // Validate claim type first.
  if (!isValidClaimType(claimType)) {
    const error = classifyVerificationError(new InvalidClaimTypeError(claimType), {
      fallbackCategory: "unsupported_credential",
      fallbackCode: "unsupported_credential",
    });
    return {
      outcome: "unsupported",
      status: "unsupported",
      valid: false,
      error: error.message,
      errorCategory: error.category,
      errorCode: error.code,
    };
  }

  let normalizedWallet: string;
  try {
    normalizedWallet = await normalizeAndValidateWallet(wallet);
  } catch (err) {
    if (err instanceof InvalidAddressError) {
      if (throwOnError) throw err;
      return {
        outcome: "unsupported",
        status: "unsupported",
        valid: false,
        error: safeVerificationMessage("invalid_input", "invalid_address"),
        errorCategory: "invalid_input",
        errorCode: "invalid_address",
      };
    }
    if (throwOnError) {
      throw new RpcError("Failed to validate Stellar address", { cause: err });
    }
    const error = classifyVerificationError(err, {
      fallbackCategory: "network_error",
      fallbackCode: "address_validation_failed",
    });
    return {
      outcome: "unavailable",
      status: "unavailable",
      valid: false,
      error: error.message,
      errorCategory: error.category,
      errorCode: error.code,
    };
  }

  const minThreshold = opts?.minThreshold;
  if (minThreshold !== undefined) {
    try {
      validateThreshold(minThreshold);
    } catch (err) {
      if (throwOnError) throw err;
      const error = classifyVerificationError(err, {
        fallbackCategory: "invalid_input",
        fallbackCode: "invalid_threshold",
      });
      return {
        outcome: "unsupported",
        status: "unsupported",
        valid: false,
        error: error.message,
        errorCategory: error.category,
        errorCode: error.code,
      };
    }
  }

  const source = opts?.source ?? "chain";

  // Unconfigured registry (chain reads only).
  if (source !== "indexer" && !_config.registryId) {
    if (throwOnError) {
      throw new ConfigError("StellarCred is not configured: missing registryId");
    }
    return {
      outcome: "unavailable",
      status: "unavailable",
      valid: false,
      error: safeVerificationMessage("configuration_error", "configuration_error"),
      errorCategory: "configuration_error",
      errorCode: "configuration_error",
    };
  }

  // Indexer source without indexerUrl.
  if ((source === "indexer" || source === "indexer-verified") && !_config.indexerUrl) {
    if (throwOnError && source === "indexer") {
      throw new ConfigError("StellarCred is not configured for indexer reads: missing indexerUrl");
    }
    if (source === "indexer") {
      return {
        outcome: "unavailable",
        status: "unavailable",
        valid: false,
        error: safeVerificationMessage("configuration_error", "configuration_error"),
        errorCategory: "configuration_error",
        errorCode: "configuration_error",
      };
    }
  }

  try {
    let verifiedAt = 0;
    let expiry = 0;
    let valid = false;

    if (minThreshold !== undefined) {
      const r = await readCheckClaimCached(normalizedWallet, claimType, minThreshold, {
        trustedIssuers: opts?.trustedIssuers,
        throwOnError: true,
        requestTimeoutMs: opts?.requestTimeoutMs,
        retryOptions: opts?.retryOptions,
        source,
        fresh: opts?.fresh,
      });
      valid = !!r;
    } else {
      const r = await readIsVerifiedCached(normalizedWallet, claimType, {
        trustedIssuers: opts?.trustedIssuers,
        throwOnError: true,
        requestTimeoutMs: opts?.requestTimeoutMs,
        retryOptions: opts?.retryOptions,
        source,
        fresh: opts?.fresh,
      });
      if (r) {
        valid = !!r.valid;
        verifiedAt = r.verifiedAt;
        expiry = r.expiry;
      }
    }

    if (!valid) {
      // Distinguish expired from not_verified when we have a record.
      const record = await readRecord(
        normalizedWallet,
        claimType,
        false,
        opts?.requestTimeoutMs,
        opts?.retryOptions,
      ).catch(() => null);
      if (record && record.expiry > 0 && record.expiry <= Math.floor(Date.now() / 1000)) {
        return {
          outcome: "expired",
          status: "expired",
          valid: false,
          verifiedAt: record.verifiedAt,
          expiry: record.expiry,
          record,
          error: safeVerificationMessage("expired_proof", "expired_proof"),
          errorCategory: "expired_proof",
          errorCode: "expired_proof",
        };
      }
      return {
        outcome: "not_verified",
        status: "not_verified",
        valid: false,
        verifiedAt,
        expiry,
        error: safeVerificationMessage("policy_rejection", "proof_not_found"),
        errorCategory: "policy_rejection",
        errorCode: "proof_not_found",
      };
    }

    // verified true but double-check expiry
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (expiry > 0 && expiry <= nowSeconds) {
      return {
        outcome: "expired",
        status: "expired",
        valid: false,
        verifiedAt,
        expiry,
        error: safeVerificationMessage("expired_proof", "expired_proof"),
        errorCategory: "expired_proof",
        errorCode: "expired_proof",
      };
    }

    return {
      outcome: "verified",
      status: "verified",
      valid: true,
      verifiedAt,
      expiry,
    };
  } catch (err) {
    const normalized = classifyVerificationError(err, {
      fallbackCategory: "unknown",
      fallbackCode: "claim_read_failed",
    });
    if (throwOnError) {
      if (
        err instanceof ConfigError ||
        err instanceof InvalidAddressError ||
        err instanceof InvalidClaimTypeError ||
        err instanceof RpcError ||
        err instanceof ContractError ||
        err instanceof IndexerError ||
        err instanceof VerificationError
      ) {
        throw err;
      }
      throw normalized;
    }
    return {
      outcome: "unavailable",
      status: "unavailable",
      valid: false,
      error: normalized.message,
      errorCategory: normalized.category,
      errorCode: normalized.code,
    };
  }
}

/**
 * Reads a wallet's credential claim and returns a granular, typed outcome
 * ("verified", "not_verified", "expired", "unsupported", "unavailable",
 * "revoked", "wrong_issuer", "unmet_threshold") without conflating
 * transport/RPC failures with absent proofs (#1007).
 */
export async function getClaimOutcome(
  wallet: string,
  claimType: string,
  opts?: ClaimOptions,
): Promise<CredentialStatusResult> {
  return checkClaimStatus(wallet, claimType, opts);
}

export const checkClaimOutcome = getClaimOutcome;
export const readClaim = getClaimOutcome;
export const readClaimOutcome = getClaimOutcome;
export const getClaimReadOutcome = getClaimOutcome;
export const getClaimReadResult = getClaimOutcome;
export const readClaimResult = getClaimOutcome;
export const getClaimStatusOutcome = getClaimOutcome;
export const readClaimStatus = getClaimOutcome;

/**
 * Batched form of {@link hasClaim}: checks several claim types for one wallet.
 */
export async function hasClaims(
  wallet: string,
  types: readonly ClaimType[],
  opts?: BatchClaimOptions,
): Promise<Partial<Record<ClaimType, boolean>>> {
  const unique = Array.from(new Set(types));
  const results: Partial<Record<ClaimType, boolean>> = {};

  if (opts?.dryRun?.enabled) {
    for (const type of unique) {
      const minThreshold = opts.minThresholds?.[type];
      if (minThreshold !== undefined) {
        validateThreshold(minThreshold);
      }
      const result = dryRunStatus(wallet, type, {
        minThreshold,
        trustedIssuers: opts.trustedIssuers,
        throwOnError: opts.throwOnError,
        dryRun: opts.dryRun,
      });
      if (result?.status === "rpc_failure" && opts.throwOnError) {
        throw new RpcError(result.error ?? "Dry-run RPC failure");
      }
      results[type] = result?.valid === true;
    }
    return results;
  }

  warnIfMissingRegistryIdOnce();

  let normalizedWallet: string;
  try {
    normalizedWallet = await normalizeAndValidateWallet(wallet);
  } catch (err) {
    if (opts?.throwOnError && err instanceof InvalidAddressError) throw err;
    for (const type of unique) {
      results[type] = false;
    }
    return results;
  }

  await fanOut(
    unique,
    async (t) => {
      try {
        const readOpts = {
          trustedIssuers: opts?.trustedIssuers,
          throwOnError: opts?.throwOnError === true,
          requestTimeoutMs: opts?.requestTimeoutMs,
          retryOptions: opts?.retryOptions,
          source: opts?.source,
          fresh: opts?.fresh,
        };
        const minThreshold = opts?.minThresholds?.[t];
        if (minThreshold !== undefined) {
          validateThreshold(minThreshold);
          results[t] = await readCheckClaimCached(normalizedWallet, t, minThreshold, readOpts);
          return;
        }
        const r = await readIsVerifiedCached(normalizedWallet, t, readOpts);
        results[t] = !!r && r.valid;
      } catch (err) {
        if (opts?.throwOnError) throw err;
        results[t] = false;
      }
    },
    opts?.source !== "indexer",
  );

  return results;
}

/**
 * Verifies every claim in a selective-disclosure preset.
 */
export async function verifyPreset(
  wallet: string,
  claims: readonly PresetClaim[],
  opts?: Pick<
    BatchClaimOptions,
    "trustedIssuers" | "requestTimeoutMs" | "throwOnError" | "retryOptions" | "source" | "fresh"
  >,
): Promise<PresetVerificationResult> {
  const types = claims.map((c) => c.type);
  const minThresholds: Partial<Record<ClaimType, number>> = {};
  for (const c of claims) {
    if (c.minThreshold !== undefined) minThresholds[c.type] = c.minThreshold;
  }

  const results = await hasClaims(wallet, types, {
    minThresholds,
    trustedIssuers: opts?.trustedIssuers,
    requestTimeoutMs: opts?.requestTimeoutMs,
    throwOnError: opts?.throwOnError,
    retryOptions: opts?.retryOptions,
    source: opts?.source,
    fresh: opts?.fresh,
  });
  const allValid = types.length > 0 && types.every((t) => results[t] === true);
  return { results, allValid };
}

/**
 * Returns every active claim a wallet has proven across all known credential
 * types.
 */
export async function getClaims(
  wallet: string,
  opts?: Pick<
    ClaimOptions,
    "throwOnError" | "requestTimeoutMs" | "retryOptions" | "dryRun" | "source"
  >,
): Promise<Claim[]> {
  const throwOnError = opts?.throwOnError === true;

  if (opts?.dryRun?.enabled) {
    return CLAIM_TYPES.flatMap((type) => {
      const result = dryRunStatus(wallet, type, { dryRun: opts.dryRun });
      return result?.valid && result.record
        ? [{ type, verifiedAt: result.record.verifiedAt, expiry: result.record.expiry }]
        : [];
    });
  }

  warnIfMissingRegistryIdOnce();

  let normalizedWallet: string;
  try {
    normalizedWallet = await normalizeAndValidateWallet(wallet);
  } catch (err) {
    if (err instanceof InvalidAddressError) {
      if (throwOnError) throw err;
      return [];
    }
    if (throwOnError) {
      throw new RpcError("Failed to validate Stellar address", { cause: err });
    }
    return [];
  }

  const results = await fanOut(
    CLAIM_TYPES,
    async (t) => {
      try {
        const r = await readIsVerified(
          normalizedWallet,
          t,
          undefined,
          throwOnError,
          opts?.requestTimeoutMs,
          opts?.retryOptions,
          opts?.source,
        );
        return r && r.valid ? { type: t, verifiedAt: r.verifiedAt, expiry: r.expiry } : null;
      } catch (err) {
        if (throwOnError) throw err;
        return null;
      }
    },
    opts?.source !== "indexer",
  );

  return results.filter((x): x is NonNullable<typeof x> => x !== null);
}

// ---------------------------------------------------------------------------
// URL builders & helpers
// ---------------------------------------------------------------------------

export { buildVerifyUrl } from "./buildVerifyUrl";
export type {
  BuildVerifyUrlOptions,
  BuildVerifyUrlClaimParams,
  KycVerifyUrlOptions,
  AgeVerifyUrlOptions,
  ThresholdVerifyUrlOptions,
  JurisdictionVerifyUrlOptions,
} from "./buildVerifyUrl";

export function buildIssuerUrl(opts: {
  returnUrl: string;
  claim?: ClaimType;
  wallet?: string;
  baseUrl?: string;
}): string {
  const base = opts.baseUrl ?? _config.baseUrl;
  const url = new URL("/issuer", base);
  url.searchParams.set("return_url", opts.returnUrl);
  if (opts.claim) url.searchParams.set("claim", opts.claim);
  if (opts.wallet) url.searchParams.set("wallet", opts.wallet);
  return url.toString();
}

export function buildBadgeUrl(options: {
  wallet: string;
  claim: string;
  theme?: "dark" | "light" | "auto";
  compact?: boolean;
  baseUrl?: string;
}): string {
  const base = options.baseUrl ?? _config.baseUrl;
  const url = new URL("/badge", base);
  url.searchParams.set("wallet", options.wallet);
  url.searchParams.set("claim", options.claim);
  if (options.theme && options.theme !== "auto") {
    url.searchParams.set("theme", options.theme);
  }
  if (options.compact) {
    url.searchParams.set("compact", "1");
  }
  return url.toString();
}

export function buildBadgeEmbedCode(options: {
  wallet: string;
  claim: string;
  theme?: "dark" | "light" | "auto";
  compact?: boolean;
  baseUrl?: string;
}): string {
  const src = buildBadgeUrl(options);
  const width = options.compact ? "180" : "260";
  const height = options.compact ? "36" : "54";
  return `<iframe src="${src}" width="${width}" height="${height}" frameborder="0" scrolling="no" style="border:none;overflow:hidden;border-radius:8px;" title="StellarCred Verification Badge"></iframe>`;
}

export interface UntrustedReturnParams {
  verified: boolean;
  wallet: string | null;
  claims: string[];
  state: string | null;
}

export function parseReturnParams(url: string | URL | URLSearchParams): UntrustedReturnParams {
  const params =
    url instanceof URLSearchParams
      ? url
      : new URL(url instanceof URL ? url.toString() : url, "http://localhost").searchParams;

  const claimsParam = params.get("sc_claims");
  return {
    verified: params.get("sc_verified") === "true",
    wallet: params.get("sc_wallet"),
    claims: claimsParam ? claimsParam.split(",").filter(Boolean) : [],
    state: params.get("sc_state"),
  };
}

// ---------------------------------------------------------------------------
// Watch claim polling
// ---------------------------------------------------------------------------

export interface WatchClaimOptions {
  pollMs?: number;
  timeoutMs?: number;
  minThreshold?: number;
  requestTimeoutMs?: number;
  /**
   * See the warning on {@link ClaimOptions.source}. Note that a lagging indexer
   * can delay detection of a freshly-submitted claim, so a poll that ends in
   * {@link TimeoutError} may reflect indexer lag rather than a missing claim.
   */
  source?: ClaimSource;
  /**
   * Retry settings for each poll's read. Stopping the watch (the returned
   * function, a resolved claim, or the timeout) also cancels any retry still
   * waiting, so a stopped watch sends no further RPC requests (#1056).
   */
  retryOptions?: Omit<RetryOptions, "signal">;
}

export interface WatchClaimCallbackOptions extends WatchClaimOptions {
  onChange: (verified: boolean) => void;
}

export function watchClaim(
  wallet: string,
  claimType: string,
  opts?: WatchClaimOptions,
): Promise<boolean>;

export function watchClaim(
  wallet: string,
  claimType: string,
  opts: WatchClaimCallbackOptions,
): () => void;

export function watchClaim(
  wallet: string,
  claimType: string,
  opts?: WatchClaimOptions | WatchClaimCallbackOptions,
): Promise<boolean> | (() => void) {
  const pollMs = opts?.pollMs ?? 3000;
  const timeoutMs = opts?.timeoutMs ?? 120000;
  const minThreshold = opts?.minThreshold;
  const source = opts?.source;
  const onChange = (opts as WatchClaimCallbackOptions)?.onChange;

  let intervalId: ReturnType<typeof setInterval>;
  let timeoutId: ReturnType<typeof setTimeout>;
  let isStopped = false;
  let lastState = false;
  let isPolling = false;
  // Aborted on stop so a poll that is waiting between retries gives up at once.
  const lifecycle = typeof AbortController !== "undefined" ? new AbortController() : undefined;
  const retryOptions: RetryOptions = { ...opts?.retryOptions, signal: lifecycle?.signal };

  const stop = () => {
    isStopped = true;
    clearInterval(intervalId);
    clearTimeout(timeoutId);
    lifecycle?.abort();
  };

  if (onChange) {
    const poll = async () => {
      if (isStopped || isPolling) return;
      isPolling = true;
      try {
        const verified = await hasClaim(wallet, claimType, {
          minThreshold,
          requestTimeoutMs: opts?.requestTimeoutMs,
          retryOptions,
          source,
          // Watching is about noticing a change, so never answer from the
          // claim cache; the fresh result still refreshes it for other callers.
          fresh: true,
        });
        if (isStopped) return;
        if (verified !== lastState) {
          lastState = verified;
          onChange(verified);
        }
      } finally {
        isPolling = false;
      }
    };

    intervalId = setInterval(poll, pollMs);
    timeoutId = setTimeout(stop, timeoutMs);
    poll();
    return stop;
  } else {
    return new Promise((resolve, reject) => {
      const poll = async () => {
        if (isStopped || isPolling) return;
        isPolling = true;
        try {
          const verified = await hasClaim(wallet, claimType, {
            minThreshold,
            requestTimeoutMs: opts?.requestTimeoutMs,
            retryOptions,
            source,
            fresh: true,
          });
          if (isStopped) return;
          if (verified) {
            stop();
            resolve(true);
          }
        } finally {
          isPolling = false;
        }
      };

      intervalId = setInterval(poll, pollMs);
      timeoutId = setTimeout(() => {
        stop();
        reject(new TimeoutError());
      }, timeoutMs);
      poll();
    });
  }
}

// ---------------------------------------------------------------------------
// Nullifier / Unique Personhood (#395)
// ---------------------------------------------------------------------------

/**
 * Derives a deterministic per-app nullifier for cross-app unlinkable Sybil resistance (#395).
 * Generates a 32-byte hex string representing the hash of secret and appContext.
 */
export function deriveNullifier(secret: string | bigint, appContext: string | bigint): string {
  const payload = `${secret.toString()}::${appContext.toString()}`;
  let h1 = 0xdeadbeef ^ 42;
  let h2 = 0x41c6ce57 ^ 42;
  for (let i = 0; i < payload.length; i++) {
    const ch = payload.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const part1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const part2 = (h2 >>> 0).toString(16).padStart(8, "0");
  const part3 = (Math.imul(h1, 31) >>> 0).toString(16).padStart(8, "0");
  const part4 = (Math.imul(h2, 37) >>> 0).toString(16).padStart(8, "0");
  return `${part1}${part2}${part3}${part4}`.padEnd(64, "0");
}

/**
 * Checks on-chain whether a nullifier has already been recorded in a given application context.
 */
export async function isNullifierUsed(
  appContext: string,
  nullifier: string,
  opts?: { requestTimeoutMs?: number; throwOnError?: boolean },
): Promise<boolean> {
  const throwOnError = opts?.throwOnError === true;
  try {
    const outcome = await executeChainRead(
      async (client) => {
        // The generated ProofRegistry bindings (packages/proof-registry) predate the
        // nullifier entrypoints (#395): the contract exposes `is_nullifier_used`, but
        // the generated client (and its spec) does not declare it yet. Call it through
        // the shape the contract actually implements so the SDK stays typed; once the
        // bindings are regenerated this narrows to the generated method.
        const typedClient = client as unknown as {
          is_nullifier_used?: (args: {
            app_context: string;
            nullifier: string;
          }) => Promise<{ result: boolean }>;
        };
        if (typeof typedClient.is_nullifier_used !== "function") {
          return { result: false };
        }
        return typedClient.is_nullifier_used({
          app_context: appContext,
          nullifier,
        });
      },
      {
        throwOnError,
        requestTimeoutMs: opts?.requestTimeoutMs ?? _config.requestTimeoutMs,
      },
    );
    if (!outcome.configured) {
      return false;
    }
    return outcome.value.result ?? false;
  } catch (err) {
    if (throwOnError) {
      if (err instanceof ConfigError) throw err;
      throw new RpcError("Failed to check nullifier usage", {
        cause: err,
      });
    }
    return false;
  }
}

/**
 * High-level unique personhood gating (#395).
 * Validates that the holder has a valid credential claim AND has not already consumed
 * their one-per-person grant in this application context.
 */
export async function verifyUniquePersonhood(params: {
  wallet: string;
  claim: ClaimType;
  appContext: string;
  nullifier: string;
  opts?: ClaimOptions;
}): Promise<{ verified: boolean; unique: boolean }> {
  const verified = await hasClaim(params.wallet, params.claim, params.opts);
  if (!verified) {
    return { verified: false, unique: false };
  }

  const alreadyUsed = await isNullifierUsed(params.appContext, params.nullifier, {
    requestTimeoutMs: params.opts?.requestTimeoutMs,
    throwOnError: params.opts?.throwOnError,
  });

  return { verified: true, unique: !alreadyUsed };
}
