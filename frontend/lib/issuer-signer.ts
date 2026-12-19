// Server-side only — never shipped to the browser.
if (typeof window !== "undefined") {
  throw new Error("lib/issuer-signer.ts is server-only and must not be imported from client code.");
}

import {
  IssuerClient,
  type Credential,
  type CredentialType,
  type ClaimParams,
} from "@stellarcred/issuer";
import {
  auditLogAppend,
  auditLogBootstrap,
  auditLogFilePath,
  auditLogPersist,
} from "./audit-log";
import { logger, stripSensitiveFields } from "./logger";
import { resolveSigningKey } from "./secrets-vault";
import { demoIssuerPrivateKeyHex } from "./issuer-service";

export interface SignParams {
  type: CredentialType;
  holder: string;
  issuerId: string;
  issuerName?: string;
  expiry?: string | number;
  attribute?: Record<string, string>;
  claimParams?: ClaimParams;
  requestId?: string;
}

export class IssuerSigner {
  private client: IssuerClient;

  constructor(privateKeyHex: string) {
    if (!/^[0-9a-fA-F]{64}$/.test(privateKeyHex)) {
      throw new Error("IssuerSigner requires a 64-character hex secp256k1 private key.");
    }
    this.client = new IssuerClient({ privateKey: privateKeyHex });
  }

  publicKey(): { x: number[]; y: number[] } {
    return this.client.publicKey();
  }

  localIssuerPubkeyBytes(): Buffer {
    const { x, y } = this.client.publicKey();
    return Buffer.from([...x, ...y]);
  }

  async issueCredential(params: SignParams): Promise<Credential> {
    const {
      type,
      holder,
      issuerId,
      issuerName = "StellarCred Authority",
      expiry = "90 days",
      attribute = {},
      claimParams,
      requestId,
    } = params;

    const credential = await this.client.issue({
      type,
      holder,
      issuerId,
      issuerName,
      expiry,
      attribute,
      claimParams,
    });

    if (requestId) {
      try {
        await auditLogBootstrap(auditLogFilePath());
        const entry = auditLogAppend({
          timestamp: credential.issuedAt,
          requestId,
          issuer: issuerId,
          commitment: credential.commitment,
        });
        await auditLogPersist(auditLogFilePath());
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
      } catch (auditError) {
        logger.error(
          stripSensitiveFields({
            event: "audit_log_persist_failed",
            issuerId,
            error: (auditError as Error).message,
            requestId,
          }),
        );
      }
    }

    return credential;
  }

  async issueCredentials(
    types: CredentialType[],
    params: Omit<SignParams, "type">,
  ): Promise<Credential[]> {
    const credentials: Credential[] = [];
    for (const type of types) {
      const cred = await this.issueCredential({ ...params, type });
      credentials.push(cred);
    }
    return credentials;
  }
}

let defaultSigner: IssuerSigner | null = null;
let defaultSignerKey: string | null = null;

/**
 * Returns the shared signer built from the issuer signing key resolved
 * through the secrets provider abstraction (Vault KV in production, env
 * fallback in local development and CI), never from a direct env read.
 */
export async function getIssuerSigner(): Promise<IssuerSigner> {
  const resolved = await resolveSigningKey();
  const key = resolved ?? demoIssuerPrivateKeyHex();
  if (!defaultSigner || defaultSignerKey !== key) {
    defaultSigner = new IssuerSigner(key);
    defaultSignerKey = key;
  }
  return defaultSigner;
}
