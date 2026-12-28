/**
 * Deterministic fixtures for the frontend E2E flow suite (issue #743).
 *
 * Nothing here calls the network. Wallet addresses, issuer address, contract
 * IDs, timestamps, and credentials are fixed constants so every run starts
 * from the same seeded state.
 *
 * The contract IDs are valid StrKey-encoded contract IDs (not the
 * checksum-free `C000…001` placeholders) so client-side `Contract` and
 * `Address` parsing behaves exactly as it does in production. They are also
 * the values passed to the frontend build and to `playwright.config.ts`.
 */

import type { Credential } from "../../lib/credential";

/** Fixed test clock: 2026-01-15T12:00:00Z. Use with `page.clock.setFixedTime`. */
export const E2E_NOW_MS = Date.UTC(2026, 0, 15, 12, 0, 0);
export const E2E_NOW_SEC = Math.floor(E2E_NOW_MS / 1000);

const DAY_SEC = 86_400;

/** Deterministic valid Stellar public key used as the holder wallet. */
export const E2E_WALLET =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

/** Deterministic valid Stellar public key used as the demo issuer. */
export const E2E_ISSUER =
  "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57";

/** Deterministic transaction hash returned by the mocked Soroban RPC. */
export const E2E_TX_HASH = "a".repeat(64);

/** Stub contract IDs shared with the build environment and Playwright config. */
export const E2E_CONTRACT_IDS = {
  proofRegistry:
    "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526",
  issuerRegistry:
    "CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ",
  credentialVerifier:
    "CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGCK3",
  gatedPool:
    "CACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAINCW",
} as const;

function bytes(length: number, value: number): number[] {
  return Array.from({ length }, () => value);
}

/** Unproved age credential — the one used to exercise prove + submit. */
export const UNPROVED_AGE_CREDENTIAL: Credential = {
  type: "age",
  title: "Age Verified",
  claim: "age ≥ 18",
  issuer: "StellarCred Authority",
  issuerId: E2E_ISSUER,
  holder: E2E_WALLET,
  value: "1995-06-15",
  salt: "0x111",
  commitment: "0x222",
  sig: bytes(64, 1),
  issuerPubX: bytes(32, 2),
  issuerPubY: bytes(32, 3),
  issuedAt: E2E_NOW_SEC,
  expiry: "90 days",
  circuitVersion: "1.0.0",
  circuitVkVersion: 1,
  issuerStatus: "active",
  issuerStatusCheckedAt: E2E_NOW_SEC,
};

/**
 * Active on-chain credential with a distinct type/title that is not present
 * in the holder page's preview fixtures, so tests can tell real seeded
 * credentials apart from preview data.
 */
export const ACTIVE_PROVED_CREDENTIAL: Credential = {
  type: "accreditation",
  title: "Accredited Investor",
  claim: "net worth ≥ $1,000,000",
  issuer: "StellarCred Authority",
  issuerId: E2E_ISSUER,
  holder: E2E_WALLET,
  value: "1500000",
  salt: "0x333",
  commitment: "0x444",
  sig: bytes(64, 4),
  issuerPubX: bytes(32, 5),
  issuerPubY: bytes(32, 6),
  issuedAt: E2E_NOW_SEC - 10 * DAY_SEC,
  expiry: "90 days",
  provedAt: E2E_NOW_SEC - 2 * DAY_SEC,
  provedTxHash: "b".repeat(64),
  circuitVersion: "1.0.0",
  circuitVkVersion: 1,
  issuerStatus: "active",
  issuerStatusCheckedAt: E2E_NOW_SEC,
};
