const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const { leafHash, nodeHash, poseidon2Hash } = require("../circuits/scripts/merkle_tree");
const {
  FIELD_MAX,
  MAX_DEPTH,
  buildMMR,
  mmrMembershipProof,
  frameRevokedList,
  nonMembershipProof,
} = require("../circuits/scripts/mmr");

const REVOCATION_DOMAIN = 0x5245564f4bn;

// Recompute a leaf root from a path and index; mirrors peak_root in the circuit.
function rootFromPath(value, pathHashes, leafIndex, height) {
  let cur = leafHash(value);
  for (let lvl = 0; lvl < height; lvl++) {
    const bit = Number((BigInt(leafIndex) >> BigInt(lvl)) & 1n);
    const sib = BigInt(pathHashes[lvl]);
    cur = bit === 0 ? nodeHash(cur, sib) : nodeHash(sib, cur);
  }
  return cur;
}

describe("MMR non-revocation helper (#1034)", () => {
  it("builds canonical peaks for a 3-leaf MMR (2 + 1)", () => {
    const values = [0n, 10n, 20n];
    const { peaks } = buildMMR(values);
    assert.strictEqual(peaks[0], leafHash(20n));
    assert.strictEqual(peaks[1], nodeHash(leafHash(0n), leafHash(10n)));
    for (let h = 2; h < MAX_DEPTH; h++) assert.strictEqual(peaks[h], 0n);
  });

  it("verifies a membership proof against its peak root", () => {
    const values = frameRevokedList([12n, 99n]);
    for (const value of values) {
      const proof = mmrMembershipProof(values, value);
      const rebuilt = rootFromPath(
        value,
        proof.path,
        proof.leafIndex,
        proof.peakHeight,
      );
      assert.strictEqual(rebuilt, proof.root);
      assert.strictEqual(proof.root, proof.peaks[proof.peakHeight]);
    }
  });

  it("proves non-membership inside a single peak", () => {
    const revoked = [10n, 20n];
    const credentialId = 15n;
    const proof = nonMembershipProof(revoked, credentialId);
    assert.strictEqual(proof.leftHeight, proof.rightHeight);
    assert.strictEqual(proof.rightIndex, proof.leftIndex + 1);
    assert.ok(proof.leftValue < proof.credentialId);
    assert.ok(proof.credentialId < proof.rightValue);

    const peak = proof.peaks[proof.leftHeight];
    assert.strictEqual(
      rootFromPath(proof.leftValue, proof.leftPath, proof.leftIndex, proof.leftHeight),
      peak,
    );
    assert.strictEqual(
      rootFromPath(proof.rightValue, proof.rightPath, proof.rightIndex, proof.rightHeight),
      peak,
    );
  });

  it("proves non-membership across a peak boundary", () => {
    const credentialId = 50n;
    // Frame list is [0, 25, FIELD_MAX] (3 leaves -> peaks height 1 and 0).
    const proof = nonMembershipProof([25n], credentialId);
    assert.strictEqual(proof.leftHeight, 1);
    assert.strictEqual(proof.leftIndex, 1);
    assert.strictEqual(proof.rightHeight, 0);
    assert.strictEqual(proof.rightIndex, 0);
    assert.strictEqual(proof.leftValue, 25n);
    assert.strictEqual(proof.rightValue, FIELD_MAX);
    assert.strictEqual(proof.peaks[2], 0n);

    assert.strictEqual(
      rootFromPath(proof.leftValue, proof.leftPath, proof.leftIndex, proof.leftHeight),
      proof.peaks[1],
    );
    assert.strictEqual(
      rootFromPath(proof.rightValue, proof.rightPath, proof.rightIndex, proof.rightHeight),
      proof.peaks[0],
    );
  });

  it("rejects a revoked credential", () => {
    assert.throws(
      () => nonMembershipProof([10n, 20n], 20n),
      /revoked/i,
    );
  });

  it("frames an empty revocation list with both sentinels", () => {
    const framed = frameRevokedList([]);
    assert.deepStrictEqual(framed, [0n, FIELD_MAX]);
    const proof = nonMembershipProof([], 12345n);
    assert.strictEqual(proof.leftValue, 0n);
    assert.strictEqual(proof.rightValue, FIELD_MAX);
  });

  it("sorts the framed list and rejects duplicates", () => {
    assert.deepStrictEqual(frameRevokedList([9n, 2n, 7n]), [0n, 2n, 7n, 9n, FIELD_MAX]);
    assert.throws(() => frameRevokedList([7n, 7n]), /Duplicate/);
  });

  it("rejects a forged leaf that does not hash to the peak root", () => {
    const proof = nonMembershipProof([25n], 50n);
    const forgedRoot = rootFromPath(
      proof.leftValue + 1n,
      proof.leftPath,
      proof.leftIndex,
      proof.leftHeight,
    );
    assert.notStrictEqual(forgedRoot, proof.peaks[proof.leftHeight]);
  });

  it("matches the committed Prover.toml witness", () => {
    const toml = fs.readFileSync(
      path.join(__dirname, "../circuits/non_revocation/Prover.toml"),
      "utf8",
    );
    const witness = {};
    for (const line of toml.split("\n")) {
      if (!line.trim()) continue;
      const [key, raw] = line.split("=").map((s) => s.trim());
      const value = raw.startsWith("[")
        ? raw.slice(1, -1).split(",").map((s) => s.trim().replace(/^"|"$/g, "")).filter(Boolean)
        : raw.replace(/^"|"$/g, "");
      witness[key] = value;
    }
    const value = BigInt(witness.value);
    const salt = BigInt(witness.salt);
    assert.strictEqual(
      poseidon2Hash([value, salt], 2).toString(),
      witness.commitment,
    );
    const id = poseidon2Hash([value, salt, REVOCATION_DOMAIN], 3);
    assert.strictEqual(id.toString(), witness.credential_id);

    const proof = nonMembershipProof([id - 2n], id);
    assert.strictEqual(proof.leftHeight, Number(witness.left_height));
    assert.strictEqual(proof.leftIndex, Number(witness.left_index));
    assert.strictEqual(proof.rightHeight, Number(witness.right_height));
    assert.strictEqual(proof.rightIndex, Number(witness.right_index));
    assert.deepStrictEqual(proof.peaks.map(String), witness.mmr_peaks);
  });
});
