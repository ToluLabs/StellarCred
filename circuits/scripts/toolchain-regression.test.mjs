import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  canonicalizeJson,
  compareToolchainReports,
  diffPublicInputSignatures,
  evaluateConstraintRegression,
  extractPublicInputSignature,
  parseAcirOpcodesFromInfo,
  validateMatrixManifest,
} from "./toolchain-regression.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");
const MATRIX_PATH = path.join(REPO_ROOT, "circuits", "toolchain-matrix.json");

describe("toolchain-regression (#1033)", () => {
  it("validates the committed circuits/toolchain-matrix.json against repo toolchain pins", () => {
    const matrix = JSON.parse(readFileSync(MATRIX_PATH, "utf8"));
    const errors = validateMatrixManifest(matrix, REPO_ROOT);
    assert.deepStrictEqual(errors, []);
  });

  it("detects pinned Noir version drift in manifest validation", () => {
    const matrix = JSON.parse(readFileSync(MATRIX_PATH, "utf8"));
    const pinned = matrix.toolchains.find((t) => t.role === "pinned");
    pinned.noirVersion = "1.0.0-beta.99";
    const errors = validateMatrixManifest(matrix, REPO_ROOT);
    assert.ok(errors.some((e) => e.includes("Pinned Noir version drift")));
  });

  it("canonicalizes ABI JSON deterministically regardless of key order", () => {
    const a = canonicalizeJson({ b: 2, a: { y: 1, x: [3, { d: 4, c: 5 }] } });
    const b = canonicalizeJson({ a: { x: [3, { c: 5, d: 4 }], y: 1 }, b: 2 });
    assert.strictEqual(JSON.stringify(a), JSON.stringify(b));
  });

  it("extracts and diffs public-input ABI signatures accurately", () => {
    const baseAbi = {
      parameters: [
        { name: "secret", type: { kind: "field" }, visibility: "private" },
        { name: "commitment", type: { kind: "field" }, visibility: "public" },
        { name: "issuer_x", type: { kind: "array", length: 32, type: { kind: "integer", sign: "unsigned", width: 8 } }, visibility: "public" },
      ],
      return_type: null,
    };
    const sameAbi = {
      parameters: [
        // Private parameter rename does not alter public inputs.
        { name: "renamed_secret", type: { kind: "field" }, visibility: "private" },
        { name: "commitment", type: { kind: "field" }, visibility: "public" },
        { name: "issuer_x", type: { type: { width: 8, sign: "unsigned", kind: "integer" }, length: 32, kind: "array" }, visibility: "public" },
      ],
      return_type: null,
    };
    const driftedAbi = {
      parameters: [
        { name: "commitment", type: { kind: "field" }, visibility: "public" },
        { name: "issuer_x", type: { kind: "field" }, visibility: "public" },
      ],
      return_type: null,
    };

    const sigBase = extractPublicInputSignature(baseAbi);
    const sigSame = extractPublicInputSignature(sameAbi);
    const sigDrifted = extractPublicInputSignature(driftedAbi);

    assert.deepStrictEqual(diffPublicInputSignatures(sigBase, sigSame), []);
    const diffs = diffPublicInputSignatures(sigBase, sigDrifted);
    assert.strictEqual(diffs.length, 1);
    assert.match(diffs[0], /issuer_x.*type changed/);
  });

  it("parses ACIR opcodes from both flat and nested nargo info JSON shapes", () => {
    assert.strictEqual(parseAcirOpcodesFromInfo({ programs: [{ acir_opcodes: 582 }] }), 582);
    assert.strictEqual(
      parseAcirOpcodesFromInfo({ programs: [{ functions: [{ acir_opcodes: 400 }, { acir_opcodes: 201 }] }] }),
      601,
    );
    assert.strictEqual(
      parseAcirOpcodesFromInfo(
        {
          programs: [
            { package_name: "commit", functions: [{ opcodes: 4 }] },
            { package_name: "age_proof", functions: [{ opcodes: 601 }] },
          ],
        },
        "age_proof",
      ),
      601,
    );
    assert.strictEqual(parseAcirOpcodesFromInfo({}), null);
  });

  it("enforces ACIR constraint regression thresholds", () => {
    assert.strictEqual(evaluateConstraintRegression(582, 582, 0.15).status, "ok");
    assert.strictEqual(evaluateConstraintRegression(620, 582, 0.15).status, "increase");
    assert.strictEqual(evaluateConstraintRegression(700, 582, 0.15).status, "regression");
    assert.strictEqual(evaluateConstraintRegression(500, null, 0.15).status, "no-baseline");
  });

  it("aggregates cross-version reports and flags ABI or verification regressions", () => {
    const matrix = {
      toolchains: [
        { id: "noir-1.0.0-beta.8", role: "previous" },
        { id: "noir-1.0.0-beta.9", role: "pinned" },
      ],
    };
    const okReports = [
      {
        toolchain: { id: "noir-1.0.0-beta.8", role: "previous" },
        circuits: [
          {
            circuit: "kyc_proof",
            status: "pass",
            acirOpcodes: 582,
            deterministic: true,
            abiPublicHash: "aaa",
            vkHash: "vvv",
            vkMatchPinned: true,
            proofVerified: true,
            errors: [],
          },
        ],
      },
      {
        toolchain: { id: "noir-1.0.0-beta.9", role: "pinned" },
        circuits: [
          {
            circuit: "kyc_proof",
            status: "pass",
            acirOpcodes: 582,
            deterministic: true,
            abiPublicHash: "aaa",
            vkHash: "vvv",
            vkMatchPinned: true,
            proofVerified: true,
            errors: [],
          },
        ],
      },
    ];

    const passSummary = compareToolchainReports(okReports, matrix);
    assert.strictEqual(passSummary.ok, true);
    assert.match(passSummary.markdown, /kyc_proof/);

    // Mutate ABI hash on beta.8 to ensure cross-version ABI drift is caught.
    const driftedReports = structuredClone(okReports);
    driftedReports[0].circuits[0].abiPublicHash = "bbb";
    const failSummary = compareToolchainReports(driftedReports, matrix);
    assert.strictEqual(failSummary.ok, false);
    assert.ok(failSummary.issues.some((i) => i.includes("public-input ABI drifted")));

    // Mutate ACIR opcodes on beta.8 by >15% to ensure cross-version constraint regression is caught.
    const regressedReports = structuredClone(okReports);
    regressedReports[0].circuits[0].acirOpcodes = 800;
    const regressedSummary = compareToolchainReports(regressedReports, {
      ...matrix,
      policy: { maxConstraintIncreaseRatio: 0.15 },
    });
    assert.strictEqual(regressedSummary.ok, false);
    assert.ok(regressedSummary.issues.some((i) => i.includes("ACIR opcodes regressed vs pinned")));
  });
});
