#!/usr/bin/env node
// Off-chain Merkle Mountain Range helper for the non_revocation circuit.
//
// The MMR is an append-only accumulator: leaves are added left to right and
// merged whenever two peaks of the same height exist. `peaks[h]` holds the
// root of the peak of height h (2^h leaves) or 0 when no such peak exists.
// This matches circuits/non_revocation/src/main.nr exactly.
//
// Non-membership works over a sorted revoked list framed by two sentinels
// (0 and FIELD_MAX). The proof shows two adjacent leaves in the same peak
// with left < credentialId < right.

"use strict";

const { leafHash, nodeHash, P } = require("./merkle_tree");

const MAX_DEPTH = 8;
const MAX_PEAKS = 8;
const FIELD_MAX = P - 1n;

function inField(v) {
  const x = BigInt(v);
  if (x < 0n || x >= P) throw new Error(`Value out of field range: ${x}`);
  return x;
}

// Build the MMR peaks for an ordered list of leaf values.
function buildMMR(values) {
  if (values.length > (1 << MAX_DEPTH) - 1) {
    throw new Error(`MMR supports at most ${(1 << MAX_DEPTH) - 1} leaves`);
  }
  const leaves = values.map(inField);
  // Split n into binary blocks, highest bit first, matching standard MMR.
  const peaks = new Array(MAX_PEAKS).fill(0n);
  let offset = 0;
  for (let h = MAX_PEAKS - 1; h >= 0; h--) {
    const size = 1 << h;
    if (leaves.length & size) {
      peaks[h] = buildPeakRoot(leaves.slice(offset, offset + size));
      offset += size;
    }
  }
  return { peaks, leaves };
}

// Root of a perfect binary tree over 2^h leaves.
function buildPeakRoot(block) {
  let level = block.map((v) => leafHash(v));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(nodeHash(level[i], level[i + 1]));
    }
    level = next;
  }
  return level[0];
}

// Sibling path for leaf index inside a perfect tree of `height`.
function peakPath(block, leafIndex, height) {
  const size = 1 << height;
  let level = block.map((v) => leafHash(v));
  const path = new Array(MAX_DEPTH).fill(0n);
  let idx = leafIndex;
  for (let lvl = 0; lvl < height; lvl++) {
    const sibling = idx ^ 1;
    path[lvl] = level[sibling];
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(nodeHash(level[i], level[i + 1]));
    }
    level = next;
    idx >>= 1;
  }
  // Pad unused path entries with 0; the circuit ignores levels >= height.
  void size;
  return path;
}

// Find the peak (height and offset) that contains a global leaf index.
function locatePeak(leafCount, globalIndex) {
  let offset = 0;
  for (let h = MAX_PEAKS - 1; h >= 0; h--) {
    const size = 1 << h;
    if (leafCount & size) {
      if (globalIndex >= offset && globalIndex < offset + size) {
        return { height: h, offset };
      }
      offset += size;
    }
  }
  throw new Error(`Leaf index ${globalIndex} not in MMR`);
}

// Membership proof for a value in the MMR.
function mmrMembershipProof(values, value) {
  const target = inField(value);
  const leaves = values.map(inField);
  const globalIndex = leaves.findIndex((v) => v === target);
  if (globalIndex === -1) throw new Error(`Value ${target} is not in the MMR`);
  const { peaks } = buildMMR(leaves);
  const { height, offset } = locatePeak(leaves.length, globalIndex);
  const block = leaves.slice(offset, offset + (1 << height));
  const leafIndex = globalIndex - offset;
  const path = peakPath(block, leafIndex, height);
  return {
    peaks,
    peakHeight: height,
    leafIndex,
    value: target,
    path,
    root: peaks[height],
  };
}

// Build the default framed revocation list: 0, sorted revoked IDs, FIELD_MAX.
function frameRevokedList(revokedIds) {
  const ids = revokedIds
    .map(inField)
    .filter((v) => v !== 0n && v !== FIELD_MAX);
  ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (let i = 1; i < ids.length; i++) {
    if (ids[i] === ids[i - 1]) throw new Error("Duplicate revoked ID");
  }
  return [0n, ...ids, FIELD_MAX];
}

// Non-membership proof: two adjacent sorted leaves that frame `credentialId`.
// Works for leaves in the same peak and for leaves at a peak boundary (left is
// the last leaf of its peak, right is the first leaf of the next peak).
function nonMembershipProof(revokedIds, credentialId) {
  const id = inField(credentialId);
  const leaves = frameRevokedList(revokedIds);
  const { peaks } = buildMMR(leaves);
  const pos = leaves.findIndex((v) => v >= id);
  if (pos !== -1 && leaves[pos] === id) {
    throw new Error(`Credential ${id} is revoked`);
  }
  if (pos <= 0) throw new Error(`No left sentinel bounds ${id}`);
  const leftPos = pos - 1;
  const rightPos = pos;
  const leftPeak = locatePeak(leaves.length, leftPos);
  const rightPeak = locatePeak(leaves.length, rightPos);
  const leftBlock = leaves.slice(
    leftPeak.offset,
    leftPeak.offset + (1 << leftPeak.height),
  );
  const rightBlock = leaves.slice(
    rightPeak.offset,
    rightPeak.offset + (1 << rightPeak.height),
  );
  const leftIndex = leftPos - leftPeak.offset;
  const rightIndex = rightPos - rightPeak.offset;
  const leftPath = peakPath(leftBlock, leftIndex, leftPeak.height);
  const rightPath = peakPath(rightBlock, rightIndex, rightPeak.height);
  return {
    peaks,
    leftHeight: leftPeak.height,
    leftIndex,
    rightHeight: rightPeak.height,
    rightIndex,
    leftValue: leaves[leftPos],
    rightValue: leaves[rightPos],
    leftPath,
    rightPath,
    credentialId: id,
  };
}

function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (cmd === "proof") {
    const revoked = args.slice(1, -1).map(BigInt);
    const id = BigInt(args[args.length - 1]);
    console.log(JSON.stringify(nonMembershipProof(revoked, id), (_, v) =>
      typeof v === "bigint" ? v.toString() : v, 2));
    return;
  }
  console.error(
    "Usage: node mmr.js proof <revokedId...> <credentialId>",
  );
  process.exit(2);
}

if (require.main === module) main();

module.exports = {
  MAX_DEPTH,
  MAX_PEAKS,
  FIELD_MAX,
  buildMMR,
  buildPeakRoot,
  peakPath,
  locatePeak,
  mmrMembershipProof,
  frameRevokedList,
  nonMembershipProof,
};
