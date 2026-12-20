/**
 * Wallet challenge generation, replay protection, and cryptographic claim verification.
 *
 * Implements Issue #543: Proves caller controls the wallet address before
 * checking on-chain claims, eliminating the wallet spoofing vulnerability where
 * an attacker passes someone else's verified address in return params or headers.
 */

import { Buffer } from "buffer";
import { Keypair } from "@stellar/stellar-sdk";
import {
  hasClaim,
  getClaims,
  checkClaimStatus,
  type ClaimType,
  type ClaimOptions,
  type Claim,
  type CredentialFailureReason,
  type CredentialStatusResult,
} from "./claims";
import {
  classifyVerificationError,
  type VerificationErrorCategory,
  type VerificationErrorCode,
} from "./errors";

/** Default challenge lifetime: 2 minutes, well under the 3 minute ceiling. */
export const DEFAULT_CHALLENGE_TTL_MS = 2 * 60 * 1000;
/** Hard upper bound for challenge lifetime (strictly under 3 minutes). */
export const MAX_CHALLENGE_TTL_MS = 179_000;

/**
 * A challenge payload presented to a user's wallet for cryptographic signing.
 */
export interface WalletChallenge {
  /** Random cryptographic nonce preventing replay attacks. */
  nonce: string;
  /** Unix timestamp in milliseconds when the challenge was issued. */
  issuedAt: number;
  /** Unix timestamp in milliseconds after which this challenge is invalid. */
  expiresAt: number;
  /** The full textual statement that the user signs in their wallet prompt. */
  message: string;
  /** The domain or application requesting verification. */
  domain?: string;
  /** Optional statement describing the action being authorized. */
  statement?: string;
  /** Holder public key this challenge is bound to, when supplied. */
  wallet?: string;
}

export interface CreateChallengeOptions {
  /**
   * The domain or identifier of the requesting application (e.g. "app.example.com").
   * Defaults to "stellarcred".
   */
  domain?: string;
  /**
   * Human-readable description of what the user is proving or accessing.
   * Defaults to "Prove ownership of your Stellar wallet to access gated services."
   */
  statement?: string;
  /**
   * Validity duration in milliseconds before the challenge expires.
   * Defaults to 2 minutes. Values are capped strictly under 3 minutes.
   */
  ttlMs?: number;
  /**
   * Holder Stellar public key (G...). When set, the nonce is cryptographically
   * bound to this key and verification rejects a different wallet.
   */
  wallet?: string;
}

/**
 * Storage interface for tracking challenge nonces to ensure single-use replay protection.
 */
export interface ChallengeStore {
  /** Save a newly issued challenge nonce and expiration. */
  save(nonce: string, expiresAt: number): void | Promise<void>;
  /**
   * Atomically consume a nonce. Returns true if the nonce was valid, fresh,
   * and unconsumed; false if it was already used, missing, or expired.
   */
  consume(nonce: string): boolean | Promise<boolean>;
}

/**
 * In-memory TTL challenge store with automatic expired nonce cleanup.
 */
export class MemoryChallengeStore implements ChallengeStore {
  private store = new Map<string, number>();

  save(nonce: string, expiresAt: number): void {
    this.cleanup();
    this.store.set(nonce, expiresAt);
  }

  consume(nonce: string): boolean {
    this.cleanup();
    const expiresAt = this.store.get(nonce);
    if (expiresAt === undefined) {
      return false; // Nonce not found or already consumed
    }
    this.store.delete(nonce); // Single-use consumption
    return Date.now() <= expiresAt;
  }

  private cleanup(): void {
    const now = Date.now();
    for (const [nonce, expiresAt] of this.store.entries()) {
      if (now > expiresAt) {
        this.store.delete(nonce);
      }
    }
  }

  /** Visible for testing. */
  clear(): void {
    this.store.clear();
  }
}

/** Global default in-memory challenge store. */
export const defaultChallengeStore = new MemoryChallengeStore();

/** Options for {@link ChallengeRateLimiter}. */
export interface ChallengeRateLimiterOptions {
  ipLimit?: number;
  ipWindowMs?: number;
  sessionLimit?: number;
  sessionWindowMs?: number;
}

/** Result of a challenge-creation rate-limit check. */
export interface ChallengeRateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
  reason?: "ip" | "session";
  limit: number;
  remaining: number;
}

interface ChallengeBucket {
  count: number;
  resetAt: number;
}

/**
 * In-memory fixed-window limiter for challenge generation. Enforces BOTH a
 * per-IP cap and a per-session/wallet cap so one client cannot exhaust server
 * entropy or fill the challenge store.
 */
export class ChallengeRateLimiter {
  private ipBuckets = new Map<string, ChallengeBucket>();
  private sessionBuckets = new Map<string, ChallengeBucket>();
  private readonly ipLimit: number;
  private readonly ipWindowMs: number;
  private readonly sessionLimit: number;
  private readonly sessionWindowMs: number;

  constructor(options: ChallengeRateLimiterOptions = {}) {
    this.ipLimit = options.ipLimit ?? 10;
    this.ipWindowMs = options.ipWindowMs ?? 60_000;
    this.sessionLimit = options.sessionLimit ?? 5;
    this.sessionWindowMs = options.sessionWindowMs ?? 60_000;
  }

  public check(
    input: { ip?: string; sessionId?: string; wallet?: string },
    now: number = Date.now(),
  ): ChallengeRateLimitResult {
    this.cleanup(now);
    const ip = input.ip?.trim() || "unknown";
    const sessionKey = input.wallet?.trim() || input.sessionId?.trim() || ip;

    const ipResult = this.consume(this.ipBuckets, ip, this.ipLimit, this.ipWindowMs, now);
    if (!ipResult.allowed) {
      return { ...ipResult, reason: "ip" };
    }

    const sessionResult = this.consume(
      this.sessionBuckets,
      sessionKey,
      this.sessionLimit,
      this.sessionWindowMs,
      now,
    );
    if (!sessionResult.allowed) {
      return { ...sessionResult, reason: "session" };
    }

    return {
      allowed: true,
      retryAfterSeconds: 0,
      limit: Math.min(ipResult.limit, sessionResult.limit),
      remaining: Math.min(ipResult.remaining, sessionResult.remaining),
    };
  }

  private consume(
    buckets: Map<string, ChallengeBucket>,
    key: string,
    limit: number,
    windowMs: number,
    now: number,
  ): ChallengeRateLimitResult {
    let bucket = buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    const allowed = bucket.count <= limit;
    const retryAfterSeconds = allowed ? 0 : Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    return {
      allowed,
      retryAfterSeconds,
      limit,
      remaining: Math.max(0, limit - bucket.count),
    };
  }

  private cleanup(now: number): void {
    for (const [key, bucket] of this.ipBuckets) {
      if (now >= bucket.resetAt) this.ipBuckets.delete(key);
    }
    for (const [key, bucket] of this.sessionBuckets) {
      if (now >= bucket.resetAt) this.sessionBuckets.delete(key);
    }
  }

  /** Visible for testing. */
  public reset(): void {
    this.ipBuckets.clear();
    this.sessionBuckets.clear();
  }
}

export const defaultChallengeRateLimiter = new ChallengeRateLimiter();

/** Generates 16 cryptographically random bytes as hex (no Math.random fallback
 * when a crypto source is available). */
function generateNonceCore(): string {
  const webCrypto = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (webCrypto && typeof webCrypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    webCrypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  if (webCrypto && typeof webCrypto.randomUUID === "function") {
    return webCrypto.randomUUID().replace(/-/g, "");
  }
  // Last-resort environment without Web Crypto (old Node runtimes).
  let out = "";
  for (let i = 0; i < 32; i++) out += Math.floor(Math.random() * 16).toString(16);
  return out;
}

/** Builds a nonce bound to the holder's public key when one is supplied. */
export function buildWalletBoundNonce(wallet?: string): string {
  const core = generateNonceCore();
  return wallet ? `${core}:${wallet}` : core;
}

/**
 * Generates a cryptographically random, replay-protected wallet challenge.
 *
 * @example
 * ```ts
 * const challenge = createWalletChallenge({
 *   domain: "app.lendfi.com",
 *   statement: "Sign in to verify KYC credential on LendFi",
 * });
 * // Send challenge to client to sign with Freighter or wallet of choice.
 * ```
 */
export function createWalletChallenge(
  options: CreateChallengeOptions = {},
  store: ChallengeStore = defaultChallengeStore,
): WalletChallenge {
  const domain = options.domain ?? "stellarcred";
  const statement =
    options.statement ?? "Prove ownership of your Stellar wallet to access gated services.";
  const rawTtl = options.ttlMs ?? DEFAULT_CHALLENGE_TTL_MS;
  const ttlMs = Math.max(1_000, Math.min(rawTtl, MAX_CHALLENGE_TTL_MS));
  const issuedAt = Date.now();
  const expiresAt = issuedAt + ttlMs;
  const wallet = options.wallet?.trim() || undefined;

  // Cryptographic nonce, bound to the holder's public key when supplied.
  const nonce = buildWalletBoundNonce(wallet);

  const messageLines = [
    `${domain} requests you sign this message to prove control of your Stellar account:`,
    "",
    `Statement: ${statement}`,
    `Nonce: ${nonce}`,
  ];
  if (wallet) messageLines.push(`Wallet: ${wallet}`);
  messageLines.push(
    `Issued At: ${new Date(issuedAt).toISOString()}`,
    `Expires At: ${new Date(expiresAt).toISOString()}`,
  );
  const message = messageLines.join("\n");

  const challenge: WalletChallenge = {
    nonce,
    issuedAt,
    expiresAt,
    message,
    domain,
    statement,
    ...(wallet ? { wallet } : {}),
  };

  void store.save(nonce, expiresAt);
  return challenge;
}

/**
 * Verifies a Stellar wallet Ed25519 signature over an arbitrary message or challenge string.
 */
export function verifyWalletSignature(
  wallet: string,
  message: string | Uint8Array,
  signature: string | Uint8Array,
): boolean {
  try {
    const keypair = Keypair.fromPublicKey(wallet);
    const msgBytes =
      typeof message === "string" ? Buffer.from(message, "utf8") : Buffer.from(message);

    let sigBytes: Buffer;
    if (typeof signature === "string") {
      const clean = signature.trim();
      // 128 hex characters = 64 bytes Ed25519 signature
      if (/^[0-9a-fA-F]{128}$/.test(clean)) {
        sigBytes = Buffer.from(clean, "hex");
      } else {
        sigBytes = Buffer.from(clean, "base64");
      }
    } else {
      sigBytes = Buffer.from(signature);
    }

    return keypair.verify(msgBytes, sigBytes);
  } catch {
    return false;
  }
}

/** Parameters required for verifying a signed wallet challenge and on-chain claim. */
export interface VerifyWalletClaimParams {
  /** The Stellar wallet public key (G...) claiming access. */
  wallet: string;
  /** The challenge previously generated by `createWalletChallenge`. */
  challenge: WalletChallenge | { nonce: string; message: string; expiresAt?: number };
  /** The wallet's Ed25519 signature over `challenge.message` (hex, base64, or Uint8Array/Buffer). */
  signature: string | Uint8Array;
  /** The on-chain credential claim type to check (e.g. "kyc", "age", "funds"). */
  claim: ClaimType;
  /** Optional claim options (minThreshold, trustedIssuers, requestTimeoutMs). */
  claimOptions?: ClaimOptions;
  /** Optional custom challenge store for replay protection. Defaults to built-in store. */
  store?: ChallengeStore;
}

export type WalletClaimFailureReason =
  | "invalid_wallet"
  | "malformed_challenge"
  | "challenge_expired"
  | "challenge_replayed"
  | "invalid_signature"
  | "on_chain_error"
  | "rpc_failure"
  | "unsupported"
  | "unavailable"
  | CredentialFailureReason;

/** Typed verification result combining signature verification and on-chain claim check. */
export interface VerifyWalletClaimResult {
  /** True if and only if BOTH signature verification AND on-chain claim check succeeded. */
  ok: boolean;
  /** The wallet address evaluated. */
  wallet: string;
  /** True if wallet signature over challenge was valid and challenge was fresh (not replayed/expired). */
  signatureValid: boolean;
  /** True if on-chain credential claim is valid, unrevoked, and meets threshold/trusted issuer constraints. */
  claimValid: boolean;
  /** The on-chain claim details if the claim was found on-chain. */
  claimDetails?: Claim | null;
  /** Detailed on-chain credential status if evaluated. */
  claimStatus?: CredentialStatusResult;
  /** Specific machine-readable failure reason if verification failed. */
  failureReason?: WalletClaimFailureReason;
  /** Human-readable explanation if verification failed; never contains raw exception text. */
  error?: string;
  /** Typed failure category for programmatic recovery. */
  errorCategory?: VerificationErrorCategory;
  /** Stable diagnostic identifier preserved from the original failure. */
  errorCode?: VerificationErrorCode;
}

/**
 * Verifies a wallet-signed challenge proving control of the address, then verifies
 * the specified credential claim on-chain, returning a single typed result.
 *
 * Prevents wallet spoofing attacks where an unauthorized party submits an address
 * that belongs to someone else who happens to have a valid on-chain claim.
 *
 * @example
 * ```ts
 * const result = await verifyWalletClaim({
 *   wallet: userWallet,
 *   challenge,
 *   signature: clientSignature,
 *   claim: "kyc",
 * });
 *
 * if (!result.ok) {
 *   return Response.json({ error: result.error }, { status: 403 });
 * }
 * // Access granted — caller proved control of wallet AND holds valid KYC proof.
 * ```
 */
export async function verifyWalletClaim(
  params: VerifyWalletClaimParams,
): Promise<VerifyWalletClaimResult> {
  const {
    wallet,
    challenge,
    signature,
    claim,
    claimOptions,
    store = defaultChallengeStore,
  } = params;

  if (!wallet || typeof wallet !== "string" || !wallet.startsWith("G") || wallet.length !== 56) {
    return {
      ok: false,
      wallet: wallet ?? "",
      signatureValid: false,
      claimValid: false,
      failureReason: "invalid_wallet",
      error: "Invalid Stellar wallet public address.",
      errorCategory: "invalid_input",
      errorCode: "invalid_wallet",
    };
  }

  if (!challenge || !challenge.nonce || !challenge.message) {
    return {
      ok: false,
      wallet,
      signatureValid: false,
      claimValid: false,
      failureReason: "malformed_challenge",
      error: "Invalid or malformed challenge object.",
      errorCategory: "invalid_input",
      errorCode: "malformed_challenge",
    };
  }

  // Wallet-bound challenges must be presented by the same holder key, and the
  // nonce must still carry the binding suffix (prevents replay across keys).
  const boundWallet = (challenge as WalletChallenge).wallet;
  if (boundWallet !== undefined) {
    if (boundWallet !== wallet) {
      return {
        ok: false,
        wallet,
        signatureValid: false,
        claimValid: false,
        failureReason: "invalid_wallet",
        error: "Challenge was issued for a different wallet public key.",
      };
    }
    if (!challenge.nonce.endsWith(`:${boundWallet}`)) {
      return {
        ok: false,
        wallet,
        signatureValid: false,
        claimValid: false,
        failureReason: "malformed_challenge",
        error: "Challenge nonce is not bound to the claimed wallet public key.",
      };
    }
  }

  // 1. Replay protection: consume the challenge nonce
  const fresh = await store.consume(challenge.nonce);
  if (!fresh) {
    return {
      ok: false,
      wallet,
      signatureValid: false,
      claimValid: false,
      failureReason: "challenge_replayed",
      error: "Challenge has expired or has already been used (replay attack prevented).",
      errorCategory: "authorization_error",
      errorCode: "challenge_replayed",
    };
  }

  if (challenge.expiresAt && Date.now() > challenge.expiresAt) {
    return {
      ok: false,
      wallet,
      signatureValid: false,
      claimValid: false,
      failureReason: "challenge_expired",
      error: "Challenge has expired.",
      errorCategory: "authorization_error",
      errorCode: "challenge_expired",
    };
  }

  // 2. Cryptographic signature check (proof of wallet control)
  const signatureValid = verifyWalletSignature(wallet, challenge.message, signature);
  if (!signatureValid) {
    return {
      ok: false,
      wallet,
      signatureValid: false,
      claimValid: false,
      failureReason: "invalid_signature",
      error: "Invalid signature: caller does not control the claimed wallet address.",
      errorCategory: "authorization_error",
      errorCode: "invalid_signature",
    };
  }

  // 3. On-chain claim verification
  let claimValid = false;
  let claimDetails: Claim | null = null;
  let claimStatus: CredentialStatusResult | undefined = undefined;
  try {
    claimValid = await hasClaim(wallet, claim, claimOptions);
    if (claimValid) {
      const all = await getClaims(wallet);
      claimDetails = all.find((c) => c.type === claim) ?? {
        type: claim,
        verifiedAt: Math.floor(Date.now() / 1000),
        expiry: 0,
      };
      claimStatus = {
        valid: true,
        status: "verified",
        record: {
          verifiedAt: claimDetails.verifiedAt,
          expiry: claimDetails.expiry,
          revoked: false,
          threshold: claimOptions?.minThreshold,
          vkVersion: 1,
        },
      };
    } else {
      try {
        claimStatus = await checkClaimStatus(wallet, claim, claimOptions);
      } catch {
        // fail-soft
      }
    }
  } catch (e) {
    const error = classifyVerificationError(e, {
      fallbackCategory: "network_error",
      fallbackCode: "claim_read_failed",
    });
    return {
      ok: false,
      wallet,
      signatureValid: true,
      claimValid: false,
      failureReason: "on_chain_error",
      error: error.message,
      errorCategory: error.category,
      errorCode: error.code,
    };
  }

  if (!claimValid) {
    const failureReason =
      claimStatus && claimStatus.status !== "verified" ? claimStatus.status : "not_verified";
    const detailMsg = claimStatus?.error ? ` (${claimStatus.error})` : "";
    return {
      ok: false,
      wallet,
      signatureValid: true,
      claimValid: false,
      claimStatus,
      failureReason,
      error: `Wallet does not possess an active on-chain credential.${detailMsg}`,
      errorCategory: claimStatus?.errorCategory ?? "policy_rejection",
      errorCode: claimStatus?.errorCode ?? "not_verified",
    };
  }

  return {
    ok: true,
    wallet,
    signatureValid: true,
    claimValid: true,
    claimDetails,
    claimStatus,
  };
}
