import { describe, it, expect } from "vitest";
import { poseidon2Hash } from "../poseidon2";
import {
  JURISDICTION_LEAF_DOMAIN,
  JURISDICTION_MERKLE_DEPTH,
  JURISDICTION_TREE_CAPACITY,
  buildAllowedJurisdictionSet,
  buildJurisdictionMerkleTree,
  generateJurisdictionProof,
  jurisdictionLeafHash,
  splitJurisdictionWitness,
  verifyJurisdictionProof,
} from "../jurisdiction-merkle";

// Representative ISO 3166-1 numeric codes:
// Allowed: DE=276, NG=566, JP=392, CA=124, GB=826, SG=702
// Restricted: KP=408, IR=364, SY=760, CU=192
const SUPPORTED_COUNTRIES = [124, 192, 276, 364, 392, 408, 566, 702, 760, 826];
const RESTRICTED_COUNTRIES = [192, 364, 408, 760];

describe("jurisdiction-merkle (#1028)", () => {
  it("builds an allowed jurisdiction set by excluding restricted countries", () => {
    const allowed = buildAllowedJurisdictionSet(SUPPORTED_COUNTRIES, RESTRICTED_COUNTRIES);
    expect(allowed).toEqual([124, 276, 392, 566, 702, 826]);
    for (const blocked of RESTRICTED_COUNTRIES) {
      expect(allowed).not.toContain(blocked);
    }
  });

  it("verifies Merkle inclusion proofs for every allowed country without revealing location in public inputs", () => {
    const allowed = buildAllowedJurisdictionSet(SUPPORTED_COUNTRIES, RESTRICTED_COUNTRIES);
    const tree = buildJurisdictionMerkleTree(allowed);

    expect(tree.depth).toBe(JURISDICTION_MERKLE_DEPTH);
    expect(tree.levels[0]).toHaveLength(JURISDICTION_TREE_CAPACITY);

    const roots = new Set<string>();
    for (const code of allowed) {
      const proof = generateJurisdictionProof(tree, code);
      expect(proof.path).toHaveLength(JURISDICTION_MERKLE_DEPTH);
      expect(proof.indices).toHaveLength(JURISDICTION_MERKLE_DEPTH);
      expect(verifyJurisdictionProof(proof.allowedRoot, code, proof.path, proof.indices)).toBe(
        true,
      );

      // Every allowed country produces the exact same public root — zero leakage
      // of which country or leaf index the holder holds.
      const { publicInputs, privateWitness } = splitJurisdictionWitness(code, proof);
      roots.add(publicInputs.allowedRoot);
      expect(Object.keys(publicInputs)).toEqual(["allowedRoot"]);
      expect(publicInputs.allowedRoot).toBe(tree.root.toString());
      expect(privateWitness.countryCode).toBe(String(code));
    }
    expect(roots.size).toBe(1);
  });

  it("rejects restricted jurisdictions during proof generation and verification", () => {
    const allowed = buildAllowedJurisdictionSet(SUPPORTED_COUNTRIES, RESTRICTED_COUNTRIES);
    const tree = buildJurisdictionMerkleTree(allowed);
    const validProof = generateJurisdictionProof(tree, 276);

    for (const restricted of RESTRICTED_COUNTRIES) {
      expect(() => generateJurisdictionProof(tree, restricted)).toThrow(/not in the allowed set/);
      // Reusing a valid path from another country must fail verification.
      expect(
        verifyJurisdictionProof(
          validProof.allowedRoot,
          restricted,
          validProof.path,
          validProof.indices,
        ),
      ).toBe(false);
    }
  });

  it("rejects zero padding sentinel (0) and out-of-range country codes (> 999)", () => {
    const tree = buildJurisdictionMerkleTree([276, 566, 392, 124]);
    const validProof = generateJurisdictionProof(tree, 276);

    // Even though unused slots hold jurisdictionLeafHash(0), country code 0
    // must be rejected so padding can never be forged as an allowed country.
    expect(() => generateJurisdictionProof(tree, 0)).toThrow(/Invalid ISO 3166-1/);
    expect(
      verifyJurisdictionProof(validProof.allowedRoot, 0, validProof.path, validProof.indices),
    ).toBe(false);
    expect(
      verifyJurisdictionProof(validProof.allowedRoot, 1000, validProof.path, validProof.indices),
    ).toBe(false);
    expect(
      verifyJurisdictionProof(validProof.allowedRoot, -1, validProof.path, validProof.indices),
    ).toBe(false);
  });

  it("rejects tampered sibling hashes, flipped index bits, and wrong roots", () => {
    const tree = buildJurisdictionMerkleTree([276, 566, 392, 124]);
    const proof = generateJurisdictionProof(tree, 124);

    // Tampered sibling at level 0
    const badPath = [...proof.path];
    badPath[0] = badPath[0] + 1n;
    expect(verifyJurisdictionProof(proof.allowedRoot, 124, badPath, proof.indices)).toBe(false);

    // Flipped index bit at level 0
    const badIndices = [...proof.indices];
    badIndices[0] = badIndices[0] === 0 ? 1 : 0;
    expect(verifyJurisdictionProof(proof.allowedRoot, 124, proof.path, badIndices)).toBe(false);

    // Wrong root
    expect(verifyJurisdictionProof(proof.allowedRoot + 1n, 124, proof.path, proof.indices)).toBe(
      false,
    );
  });

  it("domain-separates jurisdiction leaves from generic set_membership leaves and commitments", () => {
    const country = 276;
    const domainLeaf = jurisdictionLeafHash(country);
    const genericLeaf = poseidon2Hash([BigInt(country)], 1);
    const directDomainCheck = poseidon2Hash([JURISDICTION_LEAF_DOMAIN, BigInt(country)], 2);

    expect(domainLeaf).toBe(directDomainCheck);
    expect(domainLeaf).not.toBe(genericLeaf);
  });

  it("supports full 256-country trees at maximum depth-8 capacity and rejects overflow", () => {
    const fullSet = Array.from({ length: JURISDICTION_TREE_CAPACITY }, (_, i) => i + 1);
    const tree = buildJurisdictionMerkleTree(fullSet);
    const lastCode = JURISDICTION_TREE_CAPACITY;
    const proof = generateJurisdictionProof(tree, lastCode);
    expect(verifyJurisdictionProof(proof.allowedRoot, lastCode, proof.path, proof.indices)).toBe(
      true,
    );

    const oversized = Array.from({ length: JURISDICTION_TREE_CAPACITY + 1 }, (_, i) => i + 1);
    expect(() => buildJurisdictionMerkleTree(oversized)).toThrow(/exceeds max capacity/);
  });

  it("rejects empty allowlists and deduplicates repeated country codes", () => {
    expect(() => buildJurisdictionMerkleTree([])).toThrow(/at least one/);
    const deduped = buildJurisdictionMerkleTree([276, 276, 566]);
    const clean = buildJurisdictionMerkleTree([276, 566]);
    expect(deduped.root).toBe(clean.root);
  });
});
