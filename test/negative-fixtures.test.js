"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..");
const NEGATIVE_FIXTURES_DIR = path.join(REPO_ROOT, "fixtures", "negative");
const REQUIRED_ARTIFACT_FILES = ["proof", "public_inputs", "vk"];

function collectJsonFiles(dirPath) {
  const results = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsonFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function validateNegativeFixtureJsonFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${filePath}: ${err.message}`);
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }

  const keys = Object.keys(parsed);
  if (keys.length === 0) {
    throw new Error(`Empty JSON metadata object in ${filePath}`);
  }

  const hasDescriptiveKey =
    typeof parsed.description === "string" && parsed.description.trim().length > 0;
  const hasNameOrCase =
    (typeof parsed.name === "string" && parsed.name.trim().length > 0) ||
    (typeof parsed.case === "string" && parsed.case.trim().length > 0) ||
    (typeof parsed.circuit === "string" && parsed.circuit.trim().length > 0);
  const hasExpectedKey =
    (typeof parsed.expected_error === "string" && parsed.expected_error.trim().length > 0) ||
    (typeof parsed.expectedError === "string" && parsed.expectedError.trim().length > 0) ||
    (typeof parsed.reason === "string" && parsed.reason.trim().length > 0);

  if (!hasDescriptiveKey && !hasNameOrCase && !hasExpectedKey) {
    throw new Error(
      `Missing descriptive metadata keys (e.g. description, name/circuit, expected_error) in ${filePath}`
    );
  }

  return parsed;
}

function validateNegativeFixturesDir(rootDir) {
  assert.ok(fs.existsSync(rootDir), `Negative fixtures directory must exist: ${rootDir}`);

  const fixtureDirs = fs
    .readdirSync(rootDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  assert.ok(fixtureDirs.length > 0, "fixtures/negative/ must contain at least one fixture directory");

  for (const dirName of fixtureDirs) {
    const dirPath = path.join(rootDir, dirName);
    for (const artifact of REQUIRED_ARTIFACT_FILES) {
      const artifactPath = path.join(dirPath, artifact);
      assert.ok(
        fs.existsSync(artifactPath),
        `Negative fixture ${dirName} is missing required file: ${artifact}`
      );
      const stat = fs.statSync(artifactPath);
      assert.ok(
        stat.isFile() && stat.size > 0,
        `Negative fixture ${dirName}/${artifact} must be a non-empty file`
      );
    }
  }

  const jsonFiles = collectJsonFiles(rootDir);
  for (const jsonFile of jsonFiles) {
    validateNegativeFixtureJsonFile(jsonFile);
  }

  return { fixtureDirs, jsonFiles };
}

describe("Negative Fixtures JSON & Structure Validation (#1366)", () => {
  it("validates all current negative fixture directories and any JSON metadata under fixtures/negative/", () => {
    const { fixtureDirs } = validateNegativeFixturesDir(NEGATIVE_FIXTURES_DIR);
    assert.ok(fixtureDirs.includes("kyc_wrong_issuer"));
    assert.ok(fixtureDirs.includes("kyc_truncated_inputs"));
    assert.ok(fixtureDirs.includes("kyc_wrong_circuit"));
    assert.ok(fixtureDirs.includes("age_unmet_threshold"));
  });

  it("catches broken JSON files early", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stellarcred-neg-json-"));
    try {
      const brokenPath = path.join(tmpDir, "metadata.json");
      fs.writeFileSync(brokenPath, "{ invalid json", "utf8");
      assert.throws(() => validateNegativeFixtureJsonFile(brokenPath), /Invalid JSON/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects JSON files missing descriptive metadata keys", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stellarcred-neg-meta-"));
    try {
      const emptyPath = path.join(tmpDir, "empty.json");
      fs.writeFileSync(emptyPath, "{}", "utf8");
      assert.throws(() => validateNegativeFixtureJsonFile(emptyPath), /Empty JSON metadata/);

      const undescriptivePath = path.join(tmpDir, "undescriptive.json");
      fs.writeFileSync(undescriptivePath, JSON.stringify({ foo: 123 }), "utf8");
      assert.throws(
        () => validateNegativeFixtureJsonFile(undescriptivePath),
        /Missing descriptive metadata keys/
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("accepts valid negative fixture JSON metadata", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stellarcred-neg-valid-"));
    try {
      const validPath = path.join(tmpDir, "metadata.json");
      fs.writeFileSync(
        validPath,
        JSON.stringify({
          name: "kyc_wrong_issuer",
          circuit: "kyc",
          description: "Zeroed issuer public key in public_inputs",
          expected_error: "InvalidIssuer",
        }),
        "utf8"
      );
      const parsed = validateNegativeFixtureJsonFile(validPath);
      assert.equal(parsed.name, "kyc_wrong_issuer");
      assert.equal(parsed.expected_error, "InvalidIssuer");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
