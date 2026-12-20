// Server-side only — never shipped to the browser.
if (typeof window !== "undefined") {
  throw new Error(
    "lib/issuer-service.ts is server-only and must not be imported from client code.",
  );
}

import { sha256 } from "@noble/hashes/sha2.js";
import {
  IssuerClient,
  type Credential,
  type CredentialType,
  type ClaimParams,
} from "@stellarcred/issuer";
import { logger, stripSensitiveFields } from "./logger";
import { auditLogAppend, auditLogBootstrap, auditLogFilePath, auditLogPersist } from "./audit-log";
import { enqueueOutboundEvent } from "./outbound-sink";

import { resolveSigningKey } from "./secrets-vault";

// Server-side only — never shipped to the browser.
// Issuer signing keys are never read from the environment here: they are
// resolved through the secrets provider abstraction in lib/secrets-vault.ts
// (Vault KV in production, EnvSecretsProvider for local/CI fallback). The key
// below is the deterministic public demo key of last resort, derived from a
// public string, so the app and tests run with zero configuration. The
// registered pubkey and the resolved signing key must match or ProofRegistry
// will reject every proof.
export function demoIssuerPrivateKeyHex(): string {
  return Buffer.from(sha256(new TextEncoder().encode("stellarcred-demo-issuer"))).toString("hex");
}

let demoKeyWarned = false;

/**
 * Dynamically resolves an issuer signing key from the active secrets provider
 * (Vault, env fallback, or a tenant secret reference), falling back to the
 * public demo issuer key when no secret is configured.
 */
export async function resolveIssuerSigningKey(secretRef?: string): Promise<string> {
  const resolved = await resolveSigningKey(secretRef);
  if (resolved) {
    return resolved;
  }
  if (!demoKeyWarned) {
    demoKeyWarned = true;
    logger.warn(
      stripSensitiveFields({ event: "demo_issuer_key_active" }),
      "USING PUBLIC DEMO ISSUER KEY — not for production. Store the issuer signing key in Vault (or ISSUER_PRIVATE_KEY for local development) to use a real issuer key.",
    );
  }
  return demoIssuerPrivateKeyHex();
}

let demoClient: IssuerClient | null = null;

/**
 * Lazily constructed demo-key client, used only when a caller passes no
 * provider-resolved client or signing key (unit tests, zero-config demos).
 */
function demoIssuerClient(): IssuerClient {
  if (!demoClient) {
    demoClient = new IssuerClient({ privateKey: demoIssuerPrivateKeyHex() });
  }
  return demoClient;
}

/**
 * Creates an IssuerClient instance configured with the specified private key.
 */
export function createIssuerClient(privateKeyHex: string): IssuerClient {
  return new IssuerClient({ privateKey: privateKeyHex });
}

/**
 * The server's own public key (x || y, 64 bytes) — derived from the signing
 * client's key via the package's publicKey(), not re-derived locally.
 * If a custom client is provided, uses its public key instead.
 */
export function localIssuerPubkeyBytes(customClient?: IssuerClient): Buffer {
  const { x, y } = (customClient || demoIssuerClient()).publicKey();
  return Buffer.from([...x, ...y]);
}

/**
 * The attribute fields each credential type's strict schema accepts.
 * `kyc` is a binary claim and takes none.
 */
const ATTRIBUTE_FIELDS_BY_TYPE: Record<CredentialType, readonly string[]> = {
  kyc: [],
  age: ["date_of_birth"],
  income: ["income"],
  jurisdiction: ["country_code"],
  funds: ["balance"],
  accreditation: ["net_worth"],
  employment: ["seniority"],
};

/**
 * Narrow a request's shared attributes bag to the fields one credential
 * type accepts. A multi-claim request carries every type's attributes in a
 * single bag (plus whatever else the client sent), but the issuer package
 * validates each type against a strict schema — passing the whole bag
 * rejects valid multi-type issuance and would hand unrelated fields (e.g.
 * identity data smuggled in `attributes`) to types that must never see them.
 */
export function attributesForCredentialType(
  type: string,
  attributes: Record<string, string>,
): Record<string, string> {
  const fields = ATTRIBUTE_FIELDS_BY_TYPE[type as CredentialType] ?? [];
  const narrowed: Record<string, string> = {};
  for (const field of fields) {
    if (attributes[field] !== undefined) narrowed[field] = attributes[field];
  }
  return narrowed;
}

export interface IssueAndAuditParams {
  credentialTypes: string[];
  holder: string;
  issuerId: string;
  issuerName?: string;
  expiry?: string;
  attributes: Record<string, string>;
  claimParams?: ClaimParams;
  requestId: string;
  issuerClient?: IssuerClient;
  signingKeyHex?: string;
}

/**
 * Signs commitments for each requested credential type and appends
 * PII-free audit records chained to previous entries.
 */
export async function issueAndAuditCredentials(params: IssueAndAuditParams): Promise<Credential[]> {
  const {
    credentialTypes,
    holder,
    issuerId,
    issuerName = "StellarCred Authority",
    expiry = "90 days",
    attributes,
    claimParams,
    requestId,
    issuerClient,
    signingKeyHex,
  } = params;

  const client =
    issuerClient || (signingKeyHex ? createIssuerClient(signingKeyHex) : demoIssuerClient());

  const uniqueTypes = Array.from(new Set(credentialTypes));
  const credentials: Credential[] = [];

  for (const type of uniqueTypes) {
    logger.info(
      stripSensitiveFields({
        event: "signing_started",
        credentialType: type,
        issuerId,
        walletAddress: holder,
        requestId,
      }),
    );

    const credential = await client.issue({
      type: type as CredentialType,
      holder,
      issuerId,
      issuerName,
      expiry,
      attribute: attributesForCredentialType(type, attributes),
      claimParams,
    });
    credentials.push(credential);

    logger.info(
      stripSensitiveFields({
        event: "signing_success",
        credentialType: type,
        issuerId,
        walletAddress: holder,
        requestId,
      }),
    );
  }

  // Hash-chained, PII-free issuance audit log
  try {
    await auditLogBootstrap(auditLogFilePath());
    for (const credential of credentials) {
      const entry = auditLogAppend({
        timestamp: credential.issuedAt,
        requestId,
        issuer: issuerId,
        commitment: credential.commitment,
      });
      // Audit persistence remains synchronous so the hash chain is durable
      // before issuance returns; the shared sink publishes the same redacted
      // entry without adding network latency to the request.
      enqueueOutboundEvent({ kind: "audit", payload: entry });
      logger.info(
        stripSensitiveFields({
          event: "audit_log_appended",
          credentialType: credential.type,
          issuerId,
          requestId,
          auditIndex: entry.index,
          auditHash: entry.hash,
        }),
      );
    }
    await auditLogPersist(auditLogFilePath());
  } catch (auditError) {
    logger.error(
      stripSensitiveFields({
        event: "audit_log_persist_failed",
        issuerId,
        walletAddress: holder,
        error: (auditError as Error).message,
        requestId,
      }),
    );
  }

  return credentials;
}
