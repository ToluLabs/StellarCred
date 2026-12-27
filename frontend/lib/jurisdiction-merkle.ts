/**
 * Off-chain Merkle tree builder & witness generator for the
 * `jurisdiction_merkle` Noir circuit (Issue #1028).
 *
 * Allows proving that a holder's ISO 3166-1 numeric country code is NOT in a
 * restricted jurisdiction set by proving Merkle membership in the complementary
 * allowed-jurisdiction tree, without revealing the holder's exact country,
 * region, or leaf position in public inputs.
 *
 * Hash specification (must match `circuits/jurisdiction_merkle/src/main.nr`):
 *   leaf(code)  = Poseidon2::hash([JURISDICTION_LEAF_DOMAIN, code], 2)
 *   node(l, r)  = Poseidon2::hash([l, r], 2)
 *   zero_leaf   = leaf(0)
 */

import { poseidon2Hash } from "./poseidon2";

export const JURISDICTION_MERKLE_DEPTH = 8;
export const JURISDICTION_TREE_CAPACITY = 1 << JURISDICTION_MERKLE_DEPTH; // 256
export const MAX_ISO_COUNTRY_CODE = 999;

/** ASCII "JURISDICTION" — matches `JURISDICTION_LEAF_DOMAIN` in `jurisdiction_merkle/src/main.nr`. */
export const JURISDICTION_LEAF_DOMAIN = 0x4a5552495344494354494f4en;

export interface JurisdictionMerkleTree {
  depth: number;
  allowedCodes: readonly number[];
  root: bigint;
  levels: readonly (readonly bigint[])[];
}

export interface JurisdictionMembershipProof {
  /** Public Merkle root committing to the allowed jurisdiction set. */
  allowedRoot: bigint;
  /** Private sibling hashes from leaf level (0) up to root-1. */
  path: readonly bigint[];
  /** Private left (0) / right (1) child indicator bits per level. */
  indices: readonly (0 | 1)[];
}

export interface JurisdictionPublicInputs {
  allowedRoot: string;
}

export interface JurisdictionPrivateWitness {
  countryCode: string;
  path: string[];
  indices: number[];
}

export function assertValidIsoCountryCode(code: number): void {
  if (!Number.isInteger(code) || code < 1 || code > MAX_ISO_COUNTRY_CODE) {
    throw new RangeError(
      `Invalid ISO 3166-1 numeric country code: ${code}. Expected an integer between 1 and ${MAX_ISO_COUNTRY_CODE}.`,
    );
  }
}

/** Domain-separated leaf hash matching `jurisdiction_leaf(country_code)` in Noir. */
export function jurisdictionLeafHash(countryCode: number | bigint): bigint {
  return poseidon2Hash([JURISDICTION_LEAF_DOMAIN, BigInt(countryCode)], 2);
}

/** Internal binary node hash matching `Poseidon2::hash([left, right], 2)` in Noir. */
export function jurisdictionNodeHash(left: bigint, right: bigint): bigint {
  return poseidon2Hash([left, right], 2);
}

const ZERO_SUBTREES: readonly bigint[] = (() => {
  const z: bigint[] = new Array<bigint>(JURISDICTION_MERKLE_DEPTH + 1);
  z[0] = jurisdictionLeafHash(0);
  for (let h = 1; h <= JURISDICTION_MERKLE_DEPTH; h++) {
    z[h] = jurisdictionNodeHash(z[h - 1], z[h - 1]);
  }
  return z;
})();

/**
 * Builds the canonical sorted list of allowed ISO 3166-1 numeric country codes
 * by excluding every restricted jurisdiction from the supported universe.
 */
export function buildAllowedJurisdictionSet(
  supportedCodes: readonly number[],
  restrictedCodes: readonly number[],
): number[] {
  const restricted = new Set<number>();
  for (const code of restrictedCodes) {
    assertValidIsoCountryCode(code);
    restricted.add(code);
  }

  const allowedSet = new Set<number>();
  for (const code of supportedCodes) {
    assertValidIsoCountryCode(code);
    if (!restricted.has(code)) {
      allowedSet.add(code);
    }
  }

  const sorted = Array.from(allowedSet).sort((a, b) => a - b);
  if (sorted.length > JURISDICTION_TREE_CAPACITY) {
    throw new RangeError(
      `Allowed jurisdiction set (${sorted.length}) exceeds tree capacity (${JURISDICTION_TREE_CAPACITY}).`,
    );
  }
  return sorted;
}

/**
 * Constructs a depth-8 binary Poseidon2 Merkle tree over the allowed ISO 3166-1
 * numeric country codes. Unused leaf slots are padded with `jurisdictionLeafHash(0)`.
 */
export function buildJurisdictionMerkleTree(
  allowedCodes: readonly number[],
): JurisdictionMerkleTree {
  const seen = new Set<number>();
  const normalized: number[] = [];
  for (const code of allowedCodes) {
    assertValidIsoCountryCode(code);
    if (!seen.has(code)) {
      seen.add(code);
      normalized.push(code);
    }
  }

  if (normalized.length === 0) {
    throw new Error("Allowed jurisdiction set must contain at least one valid country code.");
  }
  if (normalized.length > JURISDICTION_TREE_CAPACITY) {
    throw new RangeError(
      `Allowed jurisdiction count (${normalized.length}) exceeds max capacity (${JURISDICTION_TREE_CAPACITY}).`,
    );
  }

  const leaves: bigint[] = new Array<bigint>(JURISDICTION_TREE_CAPACITY);
  for (let i = 0; i < JURISDICTION_TREE_CAPACITY; i++) {
    leaves[i] = i < normalized.length ? jurisdictionLeafHash(normalized[i]) : ZERO_SUBTREES[0];
  }

  const levels: bigint[][] = [leaves];
  let current = leaves;
  for (let level = 1; level <= JURISDICTION_MERKLE_DEPTH; level++) {
    const next: bigint[] = new Array<bigint>(current.length / 2);
    for (let i = 0; i < current.length; i += 2) {
      next[i / 2] = jurisdictionNodeHash(current[i], current[i + 1]);
    }
    levels.push(next);
    current = next;
  }

  return {
    depth: JURISDICTION_MERKLE_DEPTH,
    allowedCodes: normalized,
    root: levels[JURISDICTION_MERKLE_DEPTH][0],
    levels,
  };
}

/**
 * Generates a private Merkle inclusion proof for `countryCode` against an
 * allowed jurisdiction tree. Throws if `countryCode` is restricted / absent.
 */
export function generateJurisdictionProof(
  tree: JurisdictionMerkleTree,
  countryCode: number,
): JurisdictionMembershipProof {
  assertValidIsoCountryCode(countryCode);
  const leafIndex = tree.allowedCodes.indexOf(countryCode);
  if (leafIndex === -1) {
    throw new Error("Jurisdiction is not in the allowed set (restricted or unsupported).");
  }

  const path: bigint[] = [];
  const indices: (0 | 1)[] = [];
  let idx = leafIndex;
  for (let level = 0; level < tree.depth; level++) {
    const isRight = (idx & 1) as 0 | 1;
    const siblingIdx = isRight === 1 ? idx - 1 : idx + 1;
    path.push(tree.levels[level][siblingIdx]);
    indices.push(isRight);
    idx >>= 1;
  }

  return {
    allowedRoot: tree.root,
    path,
    indices,
  };
}

/**
 * Verifies a jurisdiction Merkle membership proof locally, mirroring every
 * constraint of `circuits/jurisdiction_merkle/src/main.nr`.
 */
export function verifyJurisdictionProof(
  allowedRoot: bigint,
  countryCode: number,
  path: readonly bigint[],
  indices: readonly (0 | 1)[],
): boolean {
  if (!Number.isInteger(countryCode) || countryCode < 1 || countryCode > MAX_ISO_COUNTRY_CODE) {
    return false;
  }
  if (path.length !== JURISDICTION_MERKLE_DEPTH || indices.length !== JURISDICTION_MERKLE_DEPTH) {
    return false;
  }

  let current = jurisdictionLeafHash(countryCode);
  for (let i = 0; i < JURISDICTION_MERKLE_DEPTH; i++) {
    const idx = indices[i];
    if (idx !== 0 && idx !== 1) return false;
    const sibling = path[i];
    current =
      idx === 0 ? jurisdictionNodeHash(current, sibling) : jurisdictionNodeHash(sibling, current);
  }
  return current === allowedRoot;
}

/**
 * Separates proof data into strictly public inputs (containing ONLY the policy
 * Merkle root, never the country code or path) and private Noir witness fields.
 */
export function splitJurisdictionWitness(
  countryCode: number,
  proof: JurisdictionMembershipProof,
): { publicInputs: JurisdictionPublicInputs; privateWitness: JurisdictionPrivateWitness } {
  assertValidIsoCountryCode(countryCode);
  return {
    publicInputs: {
      allowedRoot: proof.allowedRoot.toString(),
    },
    privateWitness: {
      countryCode: String(countryCode),
      path: proof.path.map((h) => h.toString()),
      indices: [...proof.indices],
    },
  };
}
