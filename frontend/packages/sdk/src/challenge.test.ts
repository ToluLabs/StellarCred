import { describe, it, expect, vi, beforeEach } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import {
  createWalletChallenge,
  verifyWalletSignature,
  verifyWalletClaim,
  MemoryChallengeStore,
  ChallengeRateLimiter,
  DEFAULT_CHALLENGE_TTL_MS,
  MAX_CHALLENGE_TTL_MS,
} from "./challenge";
import * as claimsModule from "./claims";

describe("challenge generation & replay protection (#543)", () => {
  let store: MemoryChallengeStore;

  beforeEach(() => {
    store = new MemoryChallengeStore();
  });

  it("creates challenge with required fields and defaults", () => {
    const challenge = createWalletChallenge({}, store);
    expect(challenge.nonce).toBeTruthy();
    expect(typeof challenge.nonce).toBe("string");
    expect(challenge.issuedAt).toBeLessThanOrEqual(Date.now());
    expect(challenge.expiresAt).toBeGreaterThan(challenge.issuedAt);
    expect(challenge.domain).toBe("stellarcred");
    expect(challenge.message).toContain("stellarcred requests you sign this message");
    expect(challenge.message).toContain(`Nonce: ${challenge.nonce}`);
  });

  it("respects custom domain, statement, and ttlMs", () => {
    const challenge = createWalletChallenge(
      {
        domain: "lendfi.xyz",
        statement: "Verify wallet for loan disbursement",
        ttlMs: 60_000,
      },
      store,
    );
    expect(challenge.domain).toBe("lendfi.xyz");
    expect(challenge.statement).toBe("Verify wallet for loan disbursement");
    expect(challenge.expiresAt - challenge.issuedAt).toBe(60_000);
    expect(challenge.message).toContain("lendfi.xyz");
    expect(challenge.message).toContain("Verify wallet for loan disbursement");
  });

  it("generates distinct nonces for distinct challenges", () => {
    const c1 = createWalletChallenge({}, store);
    const c2 = createWalletChallenge({}, store);
    expect(c1.nonce).not.toBe(c2.nonce);
  });

  it("enforces single-use replay protection via store", () => {
    const challenge = createWalletChallenge({}, store);
    // First consume succeeds
    expect(store.consume(challenge.nonce)).toBe(true);
    // Second consume immediately fails (replay prevented)
    expect(store.consume(challenge.nonce)).toBe(false);
  });

  it("rejects expired nonces", () => {
    const expiredStore = new MemoryChallengeStore();
    expiredStore.save("expired-nonce", Date.now() - 1000);
    expect(expiredStore.consume("expired-nonce")).toBe(false);
  });

  it("defaults to a TTL strictly under 3 minutes and caps longer requests (#1086)", () => {
    expect(DEFAULT_CHALLENGE_TTL_MS).toBeLessThan(180_000);
    expect(MAX_CHALLENGE_TTL_MS).toBeLessThan(180_000);

    const defaultChallenge = createWalletChallenge({}, store);
    expect(defaultChallenge.expiresAt - defaultChallenge.issuedAt).toBe(DEFAULT_CHALLENGE_TTL_MS);
    expect(defaultChallenge.expiresAt - defaultChallenge.issuedAt).toBeLessThan(180_000);

    const longChallenge = createWalletChallenge({ ttlMs: 10 * 60 * 1000 }, store);
    expect(longChallenge.expiresAt - longChallenge.issuedAt).toBe(MAX_CHALLENGE_TTL_MS);
    expect(longChallenge.expiresAt - longChallenge.issuedAt).toBeLessThan(180_000);
  });

  it("binds the nonce to the holder public key when wallet is supplied (#1086)", () => {
    const wallet = Keypair.random().publicKey();
    const otherWallet = Keypair.random().publicKey();
    const c1 = createWalletChallenge({ wallet }, store);
    const c2 = createWalletChallenge({ wallet: otherWallet }, store);

    expect(c1.wallet).toBe(wallet);
    expect(c1.nonce.endsWith(`:${wallet}`)).toBe(true);
    expect(c1.nonce).not.toBe(c2.nonce);
    expect(c1.message).toContain(`Wallet: ${wallet}`);
    expect(c2.nonce.endsWith(`:${otherWallet}`)).toBe(true);
    expect(c2.nonce.endsWith(`:${wallet}`)).toBe(false);
  });

  it("rate limits challenge creation per IP and per session/wallet (#1086)", () => {
    const limiter = new ChallengeRateLimiter({
      ipLimit: 3,
      ipWindowMs: 60_000,
      sessionLimit: 1,
      sessionWindowMs: 60_000,
    });
    const now = 1_000_000;

    // First request for this session succeeds.
    expect(limiter.check({ ip: "1.1.1.1", sessionId: "s1" }, now).allowed).toBe(true);
    // Same session again hits the session cap.
    const sessionBlocked = limiter.check({ ip: "1.1.1.1", sessionId: "s1" }, now);
    expect(sessionBlocked.allowed).toBe(false);
    expect(sessionBlocked.reason).toBe("session");
    expect(sessionBlocked.retryAfterSeconds).toBe(60);

    // A different session passes, but the third request from the IP hits the IP cap.
    expect(limiter.check({ ip: "1.1.1.1", sessionId: "s2" }, now).allowed).toBe(true);
    const ipBlocked = limiter.check({ ip: "1.1.1.1", sessionId: "s3" }, now);
    expect(ipBlocked.allowed).toBe(false);
    expect(ipBlocked.reason).toBe("ip");

    // Another IP and session is unaffected.
    expect(limiter.check({ ip: "2.2.2.2", sessionId: "s4" }, now).allowed).toBe(true);
    // Window expiry resets the counters.
    expect(limiter.check({ ip: "1.1.1.1", sessionId: "s1" }, now + 60_001).allowed).toBe(true);
  });
});

describe("verifyWalletSignature (#543)", () => {
  const keypair = Keypair.random();
  const wallet = keypair.publicKey();
  const message = "Sign this message to prove ownership of G...";

  it("verifies valid raw signature Uint8Array", () => {
    const sig = keypair.sign(Buffer.from(message));
    expect(verifyWalletSignature(wallet, message, sig)).toBe(true);
  });

  it("verifies valid hex signature string", () => {
    const sigHex = keypair.sign(Buffer.from(message)).toString("hex");
    expect(verifyWalletSignature(wallet, message, sigHex)).toBe(true);
  });

  it("verifies valid base64 signature string", () => {
    const sigB64 = keypair.sign(Buffer.from(message)).toString("base64");
    expect(verifyWalletSignature(wallet, message, sigB64)).toBe(true);
  });

  it("rejects signature when message was tampered", () => {
    const sig = keypair.sign(Buffer.from(message));
    expect(verifyWalletSignature(wallet, message + " (tampered)", sig)).toBe(false);
  });

  it("rejects signature verified against wrong wallet (spoof attempt)", () => {
    const anotherKeypair = Keypair.random();
    const sig = keypair.sign(Buffer.from(message));
    expect(verifyWalletSignature(anotherKeypair.publicKey(), message, sig)).toBe(false);
  });

  it("fails safely on invalid or malformed wallet or signature", () => {
    expect(verifyWalletSignature("not-a-wallet", message, "invalid-sig")).toBe(false);
    expect(verifyWalletSignature(wallet, message, "")).toBe(false);
  });
});

describe("verifyWalletClaim helper (#543)", () => {
  const keypair = Keypair.random();
  const wallet = keypair.publicKey();
  let store: MemoryChallengeStore;

  beforeEach(() => {
    store = new MemoryChallengeStore();
    vi.restoreAllMocks();
  });

  it("rejects invalid wallet address", async () => {
    const challenge = createWalletChallenge({}, store);
    const result = await verifyWalletClaim({
      wallet: "G_INVALID",
      challenge,
      signature: "abc",
      claim: "kyc",
      store,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Invalid Stellar wallet public address");
  });

  it("rejects a wallet-bound challenge presented by another wallet (#1086)", async () => {
    const challenge = createWalletChallenge({ wallet }, store);
    const attacker = Keypair.random();
    const attackerSig = attacker.sign(Buffer.from(challenge.message));
    const result = await verifyWalletClaim({
      wallet: attacker.publicKey(),
      challenge,
      signature: attackerSig,
      claim: "kyc",
      store,
    });
    expect(result.ok).toBe(false);
    expect(result.signatureValid).toBe(false);
    expect(result.failureReason).toBe("invalid_wallet");
    expect(result.error).toContain("different wallet public key");
  });

  it("verifies a wallet-bound challenge signed by the bound wallet (#1086)", async () => {
    const challenge = createWalletChallenge({ wallet }, store);
    const sig = keypair.sign(Buffer.from(challenge.message));
    vi.spyOn(claimsModule, "hasClaim").mockResolvedValue(true);
    vi.spyOn(claimsModule, "getClaims").mockResolvedValue([
      { type: "kyc", verifiedAt: 1000, expiry: 2000 },
    ]);
    const result = await verifyWalletClaim({
      wallet,
      challenge,
      signature: sig,
      claim: "kyc",
      store,
    });
    expect(result.ok).toBe(true);
    expect(result.signatureValid).toBe(true);
  });

  it("rejects replayed challenges", async () => {
    const challenge = createWalletChallenge({}, store);
    const sig = keypair.sign(Buffer.from(challenge.message));

    // First run with mock hasClaim
    vi.spyOn(claimsModule, "hasClaim").mockResolvedValue(true);
    vi.spyOn(claimsModule, "getClaims").mockResolvedValue([
      {
        type: "kyc",
        verifiedAt: 1000,
        expiry: 2000,
      },
    ]);

    const res1 = await verifyWalletClaim({
      wallet,
      challenge,
      signature: sig,
      claim: "kyc",
      store,
    });
    expect(res1.ok).toBe(true);
    expect(res1.signatureValid).toBe(true);
    expect(res1.claimValid).toBe(true);

    // Second run with the same challenge nonce (replay attack)
    const res2 = await verifyWalletClaim({
      wallet,
      challenge,
      signature: sig,
      claim: "kyc",
      store,
    });
    expect(res2.ok).toBe(false);
    expect(res2.signatureValid).toBe(false);
    expect(res2.error).toContain("replay attack prevented");
  });

  it("prevents wallet spoofing: invalid signature fails before checking claims", async () => {
    const challenge = createWalletChallenge({}, store);
    // Attacker submits victim's wallet but attacker's signature
    const attackerKeypair = Keypair.random();
    const attackerSig = attackerKeypair.sign(Buffer.from(challenge.message));

    const hasClaimSpy = vi.spyOn(claimsModule, "hasClaim");

    const result = await verifyWalletClaim({
      wallet, // victim address
      challenge,
      signature: attackerSig, // invalid for victim
      claim: "kyc",
      store,
    });

    expect(result.ok).toBe(false);
    expect(result.signatureValid).toBe(false);
    expect(result.claimValid).toBe(false);
    expect(result.error).toContain("caller does not control the claimed wallet address");
    // Proof that on-chain check was not even trusted / called with spoofed identity
    expect(hasClaimSpy).not.toHaveBeenCalled();
  });

  it("returns ok: false when wallet signature is valid but on-chain claim is missing", async () => {
    const challenge = createWalletChallenge({}, store);
    const sig = keypair.sign(Buffer.from(challenge.message));

    vi.spyOn(claimsModule, "hasClaim").mockResolvedValue(false);
    vi.spyOn(claimsModule, "checkClaimStatus").mockResolvedValue({
      valid: false,
      status: "not_verified",
      record: null,
    });

    const result = await verifyWalletClaim({
      wallet,
      challenge,
      signature: sig,
      claim: "age",
      store,
    });

    expect(result.ok).toBe(false);
    expect(result.signatureValid).toBe(true);
    expect(result.claimValid).toBe(false);
    expect(result.error).toContain("does not possess an active on-chain credential");
    expect(result).toMatchObject({
      errorCategory: "policy_rejection",
      errorCode: "not_verified",
    });
  });

  it("does not expose raw on-chain exceptions", async () => {
    const challenge = createWalletChallenge({}, store);
    const sig = keypair.sign(Buffer.from(challenge.message));
    const secret = "credential=private salt=secret signature=abc witness=[1,2,3]";
    vi.spyOn(claimsModule, "hasClaim").mockResolvedValue(true);
    vi.spyOn(claimsModule, "getClaims").mockRejectedValue(new Error(secret));

    const result = await verifyWalletClaim({
      wallet,
      challenge,
      signature: sig,
      claim: "kyc",
      store,
    });

    expect(result).toMatchObject({
      ok: false,
      failureReason: "on_chain_error",
      errorCategory: "network_error",
      errorCode: "claim_read_failed",
    });
    expect(result.error).not.toContain(secret);
    expect(result.error).not.toContain("private");
  });

  it("does not interpolate an unchecked claim type into errors", async () => {
    const challenge = createWalletChallenge({}, store);
    const sig = keypair.sign(Buffer.from(challenge.message));
    const uncheckedClaim = "credential=private salt=secret";
    vi.spyOn(claimsModule, "hasClaim").mockResolvedValue(false);
    vi.spyOn(claimsModule, "checkClaimStatus").mockResolvedValue({
      valid: false,
      status: "unsupported",
      record: null,
      error: "This credential or proof format is not supported.",
      errorCategory: "unsupported_credential",
      errorCode: "unsupported_credential",
    });

    const result = await verifyWalletClaim({
      wallet,
      challenge,
      signature: sig,
      claim: uncheckedClaim as never,
      store,
    });

    expect(result.errorCategory).toBe("unsupported_credential");
    expect(result.errorCode).toBe("unsupported_credential");
    expect(result.error).not.toContain(uncheckedClaim);
    expect(result.error).not.toContain("private");
  });

  it("returns ok: true with claimDetails when signature and on-chain claim are valid", async () => {
    const challenge = createWalletChallenge({ domain: "app.fundvault.xyz" }, store);
    const sig = keypair.sign(Buffer.from(challenge.message));

    const mockClaim = {
      type: "funds",
      verifiedAt: 1780000000,
      expiry: 1800000000,
    };
    vi.spyOn(claimsModule, "hasClaim").mockResolvedValue(true);
    vi.spyOn(claimsModule, "getClaims").mockResolvedValue([mockClaim]);

    const result = await verifyWalletClaim({
      wallet,
      challenge,
      signature: sig,
      claim: "funds",
      claimOptions: { minThreshold: 50_000 },
      store,
    });

    expect(result.ok).toBe(true);
    expect(result.wallet).toBe(wallet);
    expect(result.signatureValid).toBe(true);
    expect(result.claimValid).toBe(true);
    expect(result.claimDetails).toEqual(mockClaim);
  });
});
