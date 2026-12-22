// @stellarcred/issuer — server-only credential issuance.
//
// Wraps the full StellarCred issuance pipeline: attribute -> circuit value,
// salt generation, Poseidon2 commitment (matching the Noir circuits and the
// on-chain verifier), and a secp256k1 signature over the raw commitment
// (prehash: false — Noir uses the 32-byte digest directly, no SHA-256
// pre-hash step).
//
// This module signs with a private key and must never run in a browser. The
// package.json "exports" field only defines a "node" condition, so bundlers
// that respect package exports will fail to resolve this import outside
// Node.js. This runtime check is defense-in-depth for older tooling that
// ignores exports conditions.
if (typeof window !== "undefined") {
  throw new Error(
    "@stellarcred/issuer must only be used server-side. It signs credentials " +
      "with a private key and must never run in a browser.",
  );
}

import { randomBytes } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1.js";
// Copied from public/circuits/{commit,commit3}.json by scripts/sync-circuit.mjs (prebuild).
import commitCircuit from "./commit-circuit.json";
import commit3Circuit from "./commit3-circuit.json";
import { type CredentialType, parseIssueParams, parseIssuerClientOptions } from "./schemas";

export {
  CREDENTIAL_TYPES,
  type CredentialType,
  CredentialTypeSchema,
  IssuerClientOptionsSchema,
  ClaimParamsSchema,
  ExpirySchema,
  KycAttributeSchema,
  AgeAttributeSchema,
  IncomeAttributeSchema,
  JurisdictionAttributeSchema,
  FundsAttributeSchema,
  AccreditationAttributeSchema,
  EmploymentAttributeSchema,
  IssueParamsSchema,
  IssuerValidationError,
  type IssuerValidationIssue,
  type IssueParamsValidationResult,
  type ValidatedIssueParams,
  formatZodIssues,
  validateIssueParams,
  parseIssueParams,
  parseIssuerClientOptions,
} from "./schemas";

export interface ClaimParams {
  threshold_years?: string;
  threshold?: string;
  restricted?: string[];
  /** "0" = denylist/block (default), "1" = allowlist/allow */
  mode?: string;
}

export interface Credential {
  type: CredentialType;
  title: string;
  claim: string;
  issuer: string;
  issuerId: string;
  holder: string;
  value: string;
  salt: string;
  commitment: string;
  sig: number[];
  issuerPubX: number[];
  issuerPubY: number[];
  issuedAt: number;
  expiry: string;
  /**
   * Issuer-attested tenure (years), present on `employment` credentials so the
   * holder can prove `seniority >= min_seniority` against the issuer's signed
   * commitment. Absent for other credential types.
   */
  seniority?: string;
  claimParams?: ClaimParams;
}

export interface IssueParams {
  type: CredentialType;
  holder: string;
  issuerId: string;
  issuerName: string;
  /** Either a duration string ("90 days") or an absolute unix timestamp. */
  expiry: string | number;
  /** Type-specific attribute fields, e.g. { date_of_birth: "1990-01-01" }. */
  attribute: Record<string, string>;
  claimParams?: ClaimParams;
}

export interface PreviewCredential {
  type: CredentialType;
  title: string;
  claim: string;
  issuer: string;
  issuerId: string;
  holder: string;
  commitment: string;
  issuedAt: number;
  expiry: string;
  claimParams?: ClaimParams;
  publicInputs: {
    commitment: string;
    issuerId: string;
    holder: string;
  };
  signed: false;
}

export interface Secp256k1PublicKey {
  /** 32-byte big-endian X coordinate of the secp256k1 public key. */
  x: number[];
  /** 32-byte big-endian Y coordinate of the secp256k1 public key. */
  y: number[];
}

/**
 * Pluggable signing backend (e.g., AWS KMS or HashiCorp Vault Transit) that
 * keeps issuer private keys inside an HSM / remote KMS so raw key material
 * never enters application memory (Issue #1084).
 */
export interface SigningBackend {
  readonly provider?: string;
  /** Returns the issuer's uncompressed secp256k1 public key coordinates (x, y). */
  getPublicKey(): Promise<Secp256k1PublicKey>;
  /**
   * Signs a raw 32-byte Poseidon2 commitment digest (prehash: false) and
   * returns a 64-byte low-S compact secp256k1 ECDSA signature (r || s).
   */
  signDigest(digest: Uint8Array): Promise<Uint8Array>;
}

export type IssuerClientOptions =
  | {
      /** 64-character hex secp256k1 private key. Server-side only — never NEXT_PUBLIC_. */
      privateKey: string;
      signer?: undefined;
    }
  | {
      /** Pluggable remote/HSM signing backend (AWS KMS, HashiCorp Vault Transit, etc.). */
      signer: SigningBackend;
      privateKey?: undefined;
    };

function be32(v: bigint): Uint8Array {
  const b = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    b[i] = Number(v & 255n);
    v >>= 8n;
  }
  return b;
}

function randomField(): string {
  // 31 bytes = 248 bits, always fits in BN254 scalar field.
  return "0x" + randomBytes(31).toString("hex");
}

// Derive the circuit `value` (preimage) for a credential type from the
// caller-supplied attribute fields.
function attributeToValue(type: CredentialType, attribute: Record<string, string>): string {
  switch (type) {
    case "kyc":
      // Binary claim — no attribute to commit, just a fresh random secret.
      return randomField();
    case "age": {
      const dob = attribute.date_of_birth;
      if (!dob) throw new Error("age credential requires attribute.date_of_birth");
      const days = Math.floor(new Date(dob).getTime() / 86_400_000);
      if (!Number.isFinite(days) || days < 0)
        throw new Error("Invalid date_of_birth: must be on or after 1970-01-01");
      return String(days);
    }
    case "income": {
      const income = parseInt(attribute.income ?? "", 10);
      if (!Number.isFinite(income) || income < 0)
        throw new Error("income credential requires a non-negative attribute.income");
      return String(income);
    }
    case "jurisdiction": {
      const country = parseInt(attribute.country_code ?? "", 10);
      if (!Number.isFinite(country))
        throw new Error("jurisdiction credential requires attribute.country_code");
      return String(country);
    }
    case "funds": {
      const balance = parseInt(attribute.balance ?? "", 10);
      if (!Number.isFinite(balance)) throw new Error("funds credential requires attribute.balance");
      return String(balance);
    }
    case "accreditation": {
      const netWorth = parseInt(attribute.net_worth ?? "", 10);
      if (!Number.isFinite(netWorth))
        throw new Error("accreditation credential requires attribute.net_worth");
      return String(netWorth);
    }
    case "employment": {
      // Binary "is employed" claim — the circuit constrains status != 0 so
      // the issuer only ever signs non-zero tags. Seniority is read separately
      // from attribute.seniority because it is a second preimage value for the
      // 3-arity Poseidon2 commitment.
      return "1";
    }
    default:
      throw new Error(`Unknown credential type: ${type as string}`);
  }
}

async function poseidonCommit(value: string, salt: string): Promise<string> {
  const { Noir } = await import("@noir-lang/noir_js");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const noir = new Noir(commitCircuit as any);
  const { returnValue } = await noir.execute({ value, salt });
  return String(returnValue);
}

// 3-arity Poseidon2 commitment for employment: hash([status, seniority, salt]).
// Including seniority in the preimage is what binds the issuer's signature to
// the holder's specific tenure — otherwise a holder could self-select any
// seniority >= min_seniority and still satisfy the circuit constraint.
async function poseidonCommit3(status: string, seniority: string, salt: string): Promise<string> {
  const { Noir } = await import("@noir-lang/noir_js");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const noir = new Noir(commit3Circuit as any);
  const { returnValue } = await noir.execute({ status, seniority, salt });
  return String(returnValue);
}

function issuerPublicKey(privateKey: Uint8Array): { x: number[]; y: number[] } {
  const p = secp256k1.getPublicKey(privateKey, false); // 0x04 || x || y
  return { x: Array.from(p.slice(1, 33)), y: Array.from(p.slice(33, 65)) };
}

function signCommitment(
  commitment: string,
  privateKey: Uint8Array,
): { sig: number[]; issuerX: number[]; issuerY: number[] } {
  const sig = secp256k1.sign(be32(BigInt(commitment)), privateKey, { prehash: false });
  const { x, y } = issuerPublicKey(privateKey);
  return { sig: Array.from(sig), issuerX: x, issuerY: y };
}

const TYPE_TITLE: Record<CredentialType, string> = {
  kyc: "KYC Complete",
  age: "Age Verified",
  income: "Accredited (Income)",
  jurisdiction: "Jurisdiction Eligible",
  funds: "Proof of Funds",
  accreditation: "Accredited Investor (Net Worth)",
  employment: "Employed",
};

function buildClaimLabel(type: CredentialType, claimParams?: ClaimParams): string {
  switch (type) {
    case "age":
      return `age ≥ ${claimParams?.threshold_years ?? "18"}`;
    case "income": {
      const t = Number(claimParams?.threshold ?? "200000");
      return `income > $${t.toLocaleString("en-US")}`;
    }
    case "funds": {
      const t = Number(claimParams?.threshold ?? "10000");
      return `balance > $${t.toLocaleString("en-US")}`;
    }
    case "accreditation": {
      const t = Number(claimParams?.threshold ?? "1000000");
      return `net worth ≥ $${t.toLocaleString("en-US")}`;
    }
    case "employment": {
      const t = claimParams?.threshold ?? "3";
      return `employed, seniority ≥ ${t} yrs`;
    }
    case "jurisdiction":
      return claimParams?.mode === "1" ? "country in allowed list" : "country not restricted";
    case "kyc":
    default:
      return "identity verified";
  }
}

// Normalize expiry to the "N days" string convention every Credential uses.
// A caller-supplied duration string passes through unchanged; a unix
// timestamp is converted relative to issuedAt.
function normalizeExpiry(expiry: string | number, issuedAt: number): string {
  if (typeof expiry === "string") return expiry;
  const days = Math.max(1, Math.round((expiry - issuedAt) / 86_400));
  return `${days} days`;
}

function parsePrivateKey(opts: IssuerClientOptions): Uint8Array {
  const { privateKey } = parseIssuerClientOptions(opts);
  return Uint8Array.from(Buffer.from(privateKey, "hex"));
}

export class IssuerClient {
  private readonly privateKey?: Uint8Array;
  private readonly signer?: SigningBackend;

  constructor(opts: IssuerClientOptions) {
    if (opts && "signer" in opts && opts.signer) {
      if (
        typeof opts.signer.signDigest !== "function" ||
        typeof opts.signer.getPublicKey !== "function"
      ) {
        throw new Error(
          "IssuerClient signer backend must implement signDigest(digest) and getPublicKey()",
        );
      }
      this.signer = opts.signer;
      return;
    }
    this.privateKey = parsePrivateKey(opts?.privateKey ?? "");
    this.privateKey = parsePrivateKey(opts);
  }

  /**
   * The issuer's secp256k1 public key — register this with IssuerRegistry.
   * For async remote signers (AWS KMS / HashiCorp Vault), call `await getPublicKey()`.
   */
  publicKey(): Secp256k1PublicKey {
    if (!this.privateKey) {
      throw new Error(
        "Synchronous publicKey() is unavailable when using an async remote signer; use await getPublicKey() instead.",
      );
    }
    return issuerPublicKey(this.privateKey);
  }

  /** Async public key getter supported by both local keys and remote KMS/Vault signers. */
  async getPublicKey(): Promise<Secp256k1PublicKey> {
    if (this.signer) {
      const pub = await this.signer.getPublicKey();
      if (pub.x.length !== 32 || pub.y.length !== 32) {
        throw new Error("Signing backend returned invalid secp256k1 public key coordinates");
      }
      return { x: [...pub.x], y: [...pub.y] };
    }
    return issuerPublicKey(this.privateKey!);
  }

  /**
   * Issue one credential. Every call produces its own independent
   * preimage/salt/commitment/signature — nothing is shared across calls but
   * the issuer key.
   */
  async issue(params: IssueParams): Promise<Credential> {
    const validated = parseIssueParams(params);
    const { type, holder, issuerId, issuerName, expiry, claimParams } = validated;
    const attribute = validated.attribute as Record<string, string>;
    const issuedAt = Math.floor(Date.now() / 1000);
    const value = attributeToValue(type, attribute);
    const salt = randomField();
    // Employment uses a 3-arity commitment that also binds the holder's
    // specific seniority. The seniority comes from attribute.seniority (set by
    // the issuer page) and is stored on the credential so the witness route can
    // rebuild the preimage when generating a proof.
    const commitment =
      type === "employment"
        ? await poseidonCommit3(value, attribute.seniority ?? "0", salt)
        : await poseidonCommit(value, salt);

    let sig: number[];
    let issuerX: number[];
    let issuerY: number[];
    if (this.signer) {
      const digest = be32(BigInt(commitment));
      const [rawSig, pub] = await Promise.all([
        this.signer.signDigest(digest),
        this.signer.getPublicKey(),
      ]);
      if (rawSig.length !== 64) {
        throw new Error(
          `Signing backend returned ${rawSig.length}-byte signature; expected 64-byte compact r||s`,
        );
      }
      if (pub.x.length !== 32 || pub.y.length !== 32) {
        throw new Error("Signing backend returned invalid secp256k1 public key coordinates");
      }
      sig = Array.from(rawSig);
      issuerX = [...pub.x];
      issuerY = [...pub.y];
    } else {
      const signed = signCommitment(commitment, this.privateKey!);
      sig = signed.sig;
      issuerX = signed.issuerX;
      issuerY = signed.issuerY;
    }
    const employmentExtra =
      type === "employment" && attribute.seniority ? { seniority: attribute.seniority } : {};
    return {
      type,
      title: TYPE_TITLE[type],
      claim: buildClaimLabel(type, claimParams),
      issuer: issuerName,
      issuerId,
      holder,
      value,
      salt,
      commitment,
      sig,
      issuerPubX: issuerX,
      issuerPubY: issuerY,
      issuedAt,
      expiry: normalizeExpiry(expiry, issuedAt),
      ...employmentExtra,
      ...(claimParams && Object.values(claimParams).some((v) => v !== undefined)
        ? { claimParams }
        : {}),
    };
  }
}

/**
 * Generate unsigned commitment metadata using the production attribute mapping.
 * This path does not accept or access an issuer key and cannot produce a
 * credential accepted by the proof verifier.
 */
export async function previewCredential(params: IssueParams): Promise<PreviewCredential> {
  const validated = parseIssueParams(params);
  const { type, holder, issuerId, issuerName, expiry, claimParams } = validated;
  const attribute = validated.attribute as Record<string, string>;
  const issuedAt = Math.floor(Date.now() / 1000);
  const value = attributeToValue(type, attribute);
  const salt = randomField();
  const commitment =
    type === "employment"
      ? await poseidonCommit3(value, attribute.seniority ?? "0", salt)
      : await poseidonCommit(value, salt);
  return {
    type,
    title: TYPE_TITLE[type],
    claim: buildClaimLabel(type, claimParams),
    issuer: issuerName,
    issuerId,
    holder,
    commitment,
    issuedAt,
    expiry: normalizeExpiry(expiry, issuedAt),
    ...(claimParams && Object.values(claimParams).some((v) => v !== undefined)
      ? { claimParams }
      : {}),
    publicInputs: { commitment, issuerId, holder },
    signed: false,
  };
}
