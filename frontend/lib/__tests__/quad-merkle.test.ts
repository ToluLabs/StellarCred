import { describe, it, expect } from "vitest";
import {
  DEFAULT_QUAD_DEPTH,
  QUAD_ARITY,
  buildQuadMerkleTree,
  compareMerklePoseidonCosts,
  compressQuad,
  generateQuadMerkleProof,
  generateQuadMerkleProofForIndex,
  routeQuadChildren,
  verifyQuadMerkleProof,
} from "../quad-merkle";

describe("quad-merkle (#1031)", () => {
  it("routes current node into all four child slots while preserving sibling order", () => {
    const cur = 10n;
    const sibs: [bigint, bigint, bigint] = [20n, 30n, 40n];

    expect(routeQuadChildren(cur, sibs, 0, 0)).toEqual([10n, 20n, 30n, 40n]);
    expect(routeQuadChildren(cur, sibs, 1, 0)).toEqual([20n, 10n, 30n, 40n]);
    expect(routeQuadChildren(cur, sibs, 0, 1)).toEqual([20n, 30n, 10n, 40n]);
    expect(routeQuadChildren(cur, sibs, 1, 1)).toEqual([20n, 30n, 40n, 10n]);
  });

  it("verifies inclusion proofs across all four child positions and deeper subtrees", () => {
    const values = [840, 276, 566, 356, 124, 392, 702, 826, 36, 756];
    const tree = buildQuadMerkleTree(values, DEFAULT_QUAD_DEPTH);

    expect(tree.depth).toBe(4);
    expect(tree.capacity).toBe(QUAD_ARITY ** 4);

    for (let i = 0; i < values.length; i++) {
      const proof = generateQuadMerkleProof(tree, values[i]);
      expect(proof.leafIndex).toBe(i);
      expect(proof.siblings).toHaveLength(DEFAULT_QUAD_DEPTH);
      expect(proof.pathBits).toHaveLength(DEFAULT_QUAD_DEPTH);
      expect(verifyQuadMerkleProof(tree.root, values[i], proof.siblings, proof.pathBits)).toBe(
        true,
      );
    }
  });

  it("verifies the last leaf slot (index 255) in a full 256-leaf quad tree", () => {
    const values = Array.from({ length: 256 }, (_, i) => i + 100);
    const tree = buildQuadMerkleTree(values, 4);

    const lastProof = generateQuadMerkleProofForIndex(tree, 255);
    expect(lastProof.pathBits).toEqual([
      [1, 1],
      [1, 1],
      [1, 1],
      [1, 1],
    ]);
    expect(
      verifyQuadMerkleProof(tree.root, 355, lastProof.siblings, lastProof.pathBits),
    ).toBe(true);
  });

  it("rejects non-members, tampered siblings, flipped path bits, and mismatched roots", () => {
    const tree = buildQuadMerkleTree([840, 276, 566, 356], 4);
    const proof = generateQuadMerkleProof(tree, 566);

    // Non-member
    expect(() => generateQuadMerkleProof(tree, 999)).toThrow(/not present/);
    expect(verifyQuadMerkleProof(tree.root, 999, proof.siblings, proof.pathBits)).toBe(false);

    // Tampered sibling in each of the 3 sibling lanes
    for (let lane = 0; lane < 3; lane++) {
      const tampered = proof.siblings.map(
        (s) => [s[0], s[1], s[2]] as [bigint, bigint, bigint],
      );
      tampered[0][lane] = tampered[0][lane] + 1n;
      expect(verifyQuadMerkleProof(tree.root, 566, tampered, proof.pathBits)).toBe(false);
    }

    // Flipped b0 and flipped b1
    const flipB0 = proof.pathBits.map((b) => [b[0], b[1]] as [0 | 1, 0 | 1]);
    flipB0[0][0] = flipB0[0][0] === 0 ? 1 : 0;
    expect(verifyQuadMerkleProof(tree.root, 566, proof.siblings, flipB0)).toBe(false);

    const flipB1 = proof.pathBits.map((b) => [b[0], b[1]] as [0 | 1, 0 | 1]);
    flipB1[0][1] = flipB1[0][1] === 0 ? 1 : 0;
    expect(verifyQuadMerkleProof(tree.root, 566, proof.siblings, flipB1)).toBe(false);

    // Wrong root
    expect(verifyQuadMerkleProof(tree.root + 1n, 566, proof.siblings, proof.pathBits)).toBe(false);
  });

  it("separates compression outputs across tree levels via precomputed round constants", () => {
    const children: [bigint, bigint, bigint, bigint] = [1n, 2n, 3n, 4n];
    const outputs = new Set([
      compressQuad(children, 0),
      compressQuad(children, 1),
      compressQuad(children, 2),
      compressQuad(children, 3),
    ]);
    expect(outputs.size).toBe(4);
  });

  it("supports multiple depths (e.g. depth 2 = 16 leaves, depth 5 = 1024 leaves) and rejects overflow", () => {
    const smallTree = buildQuadMerkleTree([11, 22, 33, 44, 55], 2);
    const smallProof = generateQuadMerkleProof(smallTree, 55);
    expect(verifyQuadMerkleProof(smallTree.root, 55, smallProof.siblings, smallProof.pathBits)).toBe(
      true,
    );

    const largeValues = Array.from({ length: 300 }, (_, i) => i + 1);
    expect(() => buildQuadMerkleTree(largeValues, 4)).toThrow(/max capacity/);

    const depth5Tree = buildQuadMerkleTree(largeValues, 5);
    const proof300 = generateQuadMerkleProof(depth5Tree, 300);
    expect(verifyQuadMerkleProof(depth5Tree.root, 300, proof300.siblings, proof300.pathBits)).toBe(
      true,
    );
  });

  it("cuts Poseidon2 hash invocations and total Merkle constraints by >= 35% vs binary trees", () => {
    // 256-leaf tree (depth 8 binary vs depth 4 quad): 9 -> 5 permutations (44.4% fewer)
    const cost256 = compareMerklePoseidonCosts(256);
    expect(cost256.binaryDepth).toBe(8);
    expect(cost256.quadDepth).toBe(4);
    expect(cost256.binaryPermutations).toBe(9);
    expect(cost256.quadPermutations).toBe(5);
    expect(cost256.permutationReductionPct).toBeGreaterThanOrEqual(44);
    expect(cost256.gateReductionPct).toBeGreaterThanOrEqual(35);

    // 4096-leaf tree (depth 12 binary vs depth 6 quad): 13 -> 7 permutations
    const cost4096 = compareMerklePoseidonCosts(4096);
    expect(cost4096.binaryPermutations).toBe(13);
    expect(cost4096.quadPermutations).toBe(7);
    expect(cost4096.gateReductionPct).toBeGreaterThanOrEqual(35);

    // 65,536-leaf tree (depth 16 binary vs depth 8 quad): 17 -> 9 permutations
    const cost65536 = compareMerklePoseidonCosts(65536);
    expect(cost65536.binaryPermutations).toBe(17);
    expect(cost65536.quadPermutations).toBe(9);
    expect(cost65536.gateReductionPct).toBeGreaterThanOrEqual(35);

    // Even a small 16-leaf tree achieves >= 35% gate reduction
    const cost16 = compareMerklePoseidonCosts(16);
    expect(cost16.binaryPermutations).toBe(5);
    expect(cost16.quadPermutations).toBe(3);
    expect(cost16.gateReductionPct).toBeGreaterThanOrEqual(35);
  });
});
