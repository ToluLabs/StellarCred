/**
 * 4-ary (quad-tree) Poseidon2 Merkle tree builder, verifier, and constraint
 * cost analyzer matching `circuits/quad_merkle/src/main.nr` (Issue #1031).
 *
 * Replaces binary 2-to-1 Poseidon2 sponge hashing (depth 2d, 2d internal
 * permutations) with 4-to-1 Davies-Meyer Poseidon2 compression (depth d,
 * d internal permutations) and precomputed per-level round-constant offsets,
 * reducing Poseidon2 invocations by 44–47% and total Merkle verification
 * constraints by > 35%.
 */

import {
  POSEIDON2_FULL_ROUNDS,
  POSEIDON2_PARTIAL_ROUNDS,
  POSEIDON2_WIDTH,
  fieldAdd,
  fieldMod,
  poseidon2Hash,
  poseidon2Permute,
} from "./poseidon2";

export const QUAD_ARITY = 4;
export const DEFAULT_QUAD_DEPTH = 4; // 4^4 = 256 leaves (matches set_membership)
export const MAX_QUAD_DEPTH = 8; // 4^8 = 65,536 leaves

/**
 * Precomputed per-level domain-separation round-constant offsets:
 * ASCII "QUAD_L0" .. "QUAD_L7". Levels 0..3 match `LEVEL_DOMAIN_RC` in
 * `circuits/quad_merkle/src/main.nr` byte-for-byte.
 */
export const QUAD_LEVEL_DOMAIN_RC: readonly bigint[] = [
  0x515541445f4c30n,
  0x515541445f4c31n,
  0x515541445f4c32n,
  0x515541445f4c33n,
  0x515541445f4c34n,
  0x515541445f4c35n,
  0x515541445f4c36n,
  0x515541445f4c37n,
];

export type QuadSiblings = [bigint, bigint, bigint];
export type QuadPathBits = [0 | 1, 0 | 1];

export interface QuadMerkleTree {
  depth: number;
  capacity: number;
  values: readonly bigint[];
  root: bigint;
  levels: readonly (readonly bigint[])[];
}

export interface QuadMerkleProof {
  root: bigint;
  depth: number;
  leafIndex: number;
  siblings: readonly QuadSiblings[];
  pathBits: readonly QuadPathBits[];
}

export interface MerklePoseidonCostComparison {
  leafCapacity: number;
  binaryDepth: number;
  quadDepth: number;
  binaryPermutations: number;
  quadPermutations: number;
  permutationReductionPct: number;
  binarySboxes: number;
  quadSboxes: number;
  binaryRoutingMuls: number;
  quadRoutingMuls: number;
  binaryEstimatedGates: number;
  quadEstimatedGates: number;
  gateReductionPct: number;
}

export function levelDomainRc(level: number): bigint {
  if (!Number.isInteger(level) || level < 0 || level >= QUAD_LEVEL_DOMAIN_RC.length) {
    throw new RangeError(`Quad Merkle level out of range: ${level}`);
  }
  return QUAD_LEVEL_DOMAIN_RC[level];
}

/** Leaf hash matching `quad_leaf(value)` in `circuits/quad_merkle/src/main.nr`. */
export function quadLeafHash(value: number | bigint): bigint {
  return poseidon2Hash([BigInt(value)], 1);
}

/**
 * 4-to-1 Poseidon2 Davies-Meyer compression with precomputed level-domain
 * round-constant offset — matches `compress_quad` in Noir exactly.
 */
export function compressQuad(
  children: readonly [bigint, bigint, bigint, bigint],
  level: number,
): bigint {
  const s0 = fieldAdd(children[0], levelDomainRc(level));
  const permuted = poseidon2Permute([
    s0,
    fieldMod(children[1]),
    fieldMod(children[2]),
    fieldMod(children[3]),
  ]);
  return fieldAdd(permuted[0], s0);
}

/**
 * Branchless 4-way child slot multiplexer mirroring `route_quad_children` in
 * `circuits/quad_merkle/src/main.nr`.
 */
export function routeQuadChildren(
  current: bigint,
  siblings: readonly [bigint, bigint, bigint],
  b0: 0 | 1,
  b1: 0 | 1,
): [bigint, bigint, bigint, bigint] {
  const pos = b0 + b1 * 2;
  const [s0, s1, s2] = siblings;
  switch (pos) {
    case 0:
      return [current, s0, s1, s2];
    case 1:
      return [s0, current, s1, s2];
    case 2:
      return [s0, s1, current, s2];
    case 3:
      return [s0, s1, s2, current];
    default:
      throw new RangeError(`Invalid quad slot position: ${pos}`);
  }
}

/**
 * Builds a 4-ary Poseidon2 Merkle tree of depth `depth` (capacity `4^depth`).
 * Unused leaf positions are padded with `quadLeafHash(0n)`.
 */
export function buildQuadMerkleTree(
  values: readonly (number | bigint)[],
  depth: number = DEFAULT_QUAD_DEPTH,
): QuadMerkleTree {
  if (!Number.isInteger(depth) || depth < 1 || depth > MAX_QUAD_DEPTH) {
    throw new RangeError(`Quad Merkle depth must be an integer between 1 and ${MAX_QUAD_DEPTH}.`);
  }

  const capacity = QUAD_ARITY ** depth;
  if (values.length > capacity) {
    throw new RangeError(
      `Too many leaves (${values.length}); max capacity for quad depth ${depth} is ${capacity}.`,
    );
  }

  const normalized = values.map((v) => BigInt(v));
  const zeroLeaf = quadLeafHash(0n);

  const leaves: bigint[] = new Array<bigint>(capacity);
  for (let i = 0; i < capacity; i++) {
    leaves[i] = i < normalized.length ? quadLeafHash(normalized[i]) : zeroLeaf;
  }

  const levels: bigint[][] = [leaves];
  let current = leaves;
  for (let level = 0; level < depth; level++) {
    const next: bigint[] = new Array<bigint>(current.length / QUAD_ARITY);
    for (let i = 0; i < current.length; i += QUAD_ARITY) {
      next[i / QUAD_ARITY] = compressQuad(
        [current[i], current[i + 1], current[i + 2], current[i + 3]],
        level,
      );
    }
    levels.push(next);
    current = next;
  }

  return {
    depth,
    capacity,
    values: normalized,
    root: levels[depth][0],
    levels,
  };
}

/** Generates a 4-ary Merkle inclusion proof for the leaf at `leafIndex`. */
export function generateQuadMerkleProofForIndex(
  tree: QuadMerkleTree,
  leafIndex: number,
): QuadMerkleProof {
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= tree.capacity) {
    throw new RangeError(`Leaf index ${leafIndex} out of bounds [0, ${tree.capacity - 1}].`);
  }

  const siblings: QuadSiblings[] = [];
  const pathBits: QuadPathBits[] = [];
  let idx = leafIndex;

  for (let level = 0; level < tree.depth; level++) {
    const slot = idx & 3; // 0..3
    const groupStart = idx - slot;
    const b0 = (slot & 1) as 0 | 1;
    const b1 = ((slot >> 1) & 1) as 0 | 1;

    const sibs: bigint[] = [];
    for (let offset = 0; offset < QUAD_ARITY; offset++) {
      if (offset !== slot) {
        sibs.push(tree.levels[level][groupStart + offset]);
      }
    }

    siblings.push([sibs[0], sibs[1], sibs[2]]);
    pathBits.push([b0, b1]);
    idx >>= 2;
  }

  return {
    root: tree.root,
    depth: tree.depth,
    leafIndex,
    siblings,
    pathBits,
  };
}

/** Generates a 4-ary Merkle inclusion proof for the first occurrence of `value`. */
export function generateQuadMerkleProof(
  tree: QuadMerkleTree,
  value: number | bigint,
): QuadMerkleProof {
  const target = BigInt(value);
  const idx = tree.values.indexOf(target);
  if (idx === -1) {
    throw new Error(`Value ${target.toString()} is not present in the quad Merkle tree.`);
  }
  return generateQuadMerkleProofForIndex(tree, idx);
}

/**
 * Verifies a 4-ary Merkle membership proof locally, mirroring
 * `compute_quad_root` in `circuits/quad_merkle/src/main.nr`.
 */
export function verifyQuadMerkleProof(
  root: bigint,
  value: number | bigint,
  siblings: readonly QuadSiblings[],
  pathBits: readonly QuadPathBits[],
): boolean {
  if (siblings.length === 0 || siblings.length !== pathBits.length) {
    return false;
  }
  if (siblings.length > MAX_QUAD_DEPTH) {
    return false;
  }

  let current = quadLeafHash(value);
  for (let level = 0; level < siblings.length; level++) {
    const [b0, b1] = pathBits[level];
    if ((b0 !== 0 && b0 !== 1) || (b1 !== 0 && b1 !== 1)) {
      return false;
    }
    const children = routeQuadChildren(current, siblings[level], b0, b1);
    current = compressQuad(children, level);
  }
  return current === root;
}

/**
 * Compares Poseidon2 invocation frequency, S-box evaluations, routing
 * multiplications, and estimated UltraHonk gate counts between a binary 2-to-1
 * Merkle proof and a 4-ary (quad-tree) Davies-Meyer Poseidon2 Merkle proof for
 * any power-of-4 leaf capacity (16, 64, 256, 1024, 4096, 65536, ...).
 */
export function compareMerklePoseidonCosts(leafCapacity: number): MerklePoseidonCostComparison {
  if (!Number.isInteger(leafCapacity) || leafCapacity < 4) {
    throw new RangeError("leafCapacity must be an integer >= 4.");
  }
  const binaryDepth = Math.ceil(Math.log2(leafCapacity));
  const quadDepth = Math.ceil(binaryDepth / 2);

  // 1 leaf hash + 1 permutation per internal level.
  const binaryPermutations = 1 + binaryDepth;
  const quadPermutations = 1 + quadDepth;

  // Each width-4 Poseidon2 permutation executes Rf*t + Rp = 8*4 + 56 = 88 S-boxes.
  const sboxesPerPermutation =
    POSEIDON2_FULL_ROUNDS * POSEIDON2_WIDTH + POSEIDON2_PARTIAL_ROUNDS;
  const binarySboxes = binaryPermutations * sboxesPerPermutation;
  const quadSboxes = quadPermutations * sboxesPerPermutation;

  // Routing constraints per level:
  //   Binary: 2 field multiplications per level (left/right selection)
  //   Quad:   7 field multiplications per level (1 one-hot + 6 lane mux)
  const binaryRoutingMuls = binaryDepth * 2;
  const quadRoutingMuls = quadDepth * 7;

  // UltraHonk gate estimate: ~304 gates per t=4 Poseidon2 permutation + 1 gate per routing mul.
  const gatesPerPermutation = 304;
  const binaryEstimatedGates = binaryPermutations * gatesPerPermutation + binaryRoutingMuls;
  const quadEstimatedGates = quadPermutations * gatesPerPermutation + quadRoutingMuls;

  const permutationReductionPct = Number(
    (((binaryPermutations - quadPermutations) / binaryPermutations) * 100).toFixed(2),
  );
  const gateReductionPct = Number(
    (((binaryEstimatedGates - quadEstimatedGates) / binaryEstimatedGates) * 100).toFixed(2),
  );

  return {
    leafCapacity,
    binaryDepth,
    quadDepth,
    binaryPermutations,
    quadPermutations,
    permutationReductionPct,
    binarySboxes,
    quadSboxes,
    binaryRoutingMuls,
    quadRoutingMuls,
    binaryEstimatedGates,
    quadEstimatedGates,
    gateReductionPct,
  };
}
