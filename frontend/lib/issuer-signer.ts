// Server-side only — never shipped to the browser.
if (typeof window !== "undefined") {
  throw new Error("lib/issuer-signer.ts is server-only and must not be imported from client code.");
}

import {
  IssuerClient,
  type Credential,
  type CredentialType,
  type ClaimParams,
  type Secp256k1PublicKey,
} from "@stellarcred/issuer";
import { sha256 } from "@noble/hashes/sha2.js";
import { env } from "./env";
import { auditLogAppend, auditLogBootstrap, auditLogFilePath, auditLogPersist } from "./audit-log";
import { logger, stripSensitiveFields } from "./logger";
import {
  createIssuerSigningPlugin,
  resolveConfiguredSignerProvider,
  type IssuerSigningPlugin,
} from "./issuer-signer-plugins";
import { resolveSigningKey } from "./secrets-vault";
import { demoIssuerPrivateKeyHex } from "./issuer-service";
import { attributesForType } from "./attribute-normalizer";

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
  readonly plugin?: IssuerSigningPlugin;

  constructor(privateKeyHexOrPlugin?: string | IssuerSigningPlugin) {
    if (
      privateKeyHexOrPlugin &&
      typeof privateKeyHexOrPlugin === "object" &&
      "signDigest" in privateKeyHexOrPlugin
    ) {
      this.plugin = privateKeyHexOrPlugin;
      this.client = new IssuerClient({ signer: privateKeyHexOrPlugin });
      return;
    }

    const privateKeyHex =
      typeof privateKeyHexOrPlugin === "string" ? privateKeyHexOrPlugin : undefined;
    if (!privateKeyHex) {
      const configuredProvider = resolveConfiguredSignerProvider();
      if (configuredProvider === "aws-kms" || configuredProvider === "vault-transit") {
        const plugin = createIssuerSigningPlugin({ provider: configuredProvider });
        this.plugin = plugin;
        this.client = new IssuerClient({ signer: plugin });
        return;
      }
    }

    const key =
      privateKeyHex ||
      env.ISSUER_PRIVATE_KEY ||
      Buffer.from(sha256(new TextEncoder().encode("stellarcred-demo-issuer"))).toString("hex");

    if (!privateKeyHex && !env.ISSUER_PRIVATE_KEY) {
      logger.warn(
        stripSensitiveFields({ event: "demo_issuer_key_active" }),
        "USING PUBLIC DEMO ISSUER KEY — not for production. Set ISSUER_PRIVATE_KEY or configure AWS KMS / HashiCorp Vault Transit.",
      );
    }
    this.client = new IssuerClient({ privateKey: key });
  }

  publicKey(): Secp256k1PublicKey {
    return this.client.publicKey();
  }

  async getPublicKey(): Promise<Secp256k1PublicKey> {
    return this.client.getPublicKey();
  }

  localIssuerPubkeyBytes(): Buffer {
    const { x, y } = this.client.publicKey();
    return Buffer.from([...x, ...y]);
  }

  async issuerPubkeyBytes(): Promise<Buffer> {
    const { x, y } = await this.client.getPublicKey();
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
      // See lib/issuer-service: the per-type SDK schema is `.strict()`, so a
      // multi-type attribute map must be narrowed to this type's keys.
      attribute: attributesForType(type, attribute),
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

export function resetDefaultIssuerSigner(): void {
  defaultSigner = null;
}
