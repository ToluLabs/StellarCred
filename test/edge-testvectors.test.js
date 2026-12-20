const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const EDGE_VECTORS_DIR = path.join(REPO_ROOT, "circuits", "testvectors", "edge");

function listVectorFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return listVectorFiles(entryPath);
    return /\.(json|toml)$/i.test(entry.name) ? [entryPath] : [];
  });
}

function parseVector(filePath) {
  const source = fs.readFileSync(filePath, "utf8");
  if (filePath.toLowerCase().endsWith(".json")) {
    JSON.parse(source);
    return;
  }

  // Python 3.11+ ships tomllib in the standard library, avoiding a new runtime
  // dependency solely for validating TOML test vectors.
  const result = spawnSync(
    "python3",
    ["-c", "import sys, tomllib; tomllib.loads(sys.stdin.read())"],
    { input: source, encoding: "utf8" },
  );
  if (result.error) {
    throw new Error(`Unable to run python3 to parse TOML: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || "Invalid TOML");
  }
}

describe("edge circuit test vectors", () => {
  it("parses every JSON and TOML vector in circuits/testvectors/edge", () => {
    const files = listVectorFiles(EDGE_VECTORS_DIR);
    assert.ok(files.length > 0, "Expected at least one edge test vector");

    const failures = [];
    for (const file of files) {
      try {
        parseVector(file);
      } catch (error) {
        failures.push(`${path.relative(REPO_ROOT, file)}: ${error.message}`);
      }
    }

    assert.deepEqual(failures, [], failures.join("\n"));
  });

  it("rejects malformed JSON vectors", () => {
    const malformed = path.join(
      fs.mkdtempSync(path.join(require("node:os").tmpdir(), "stellarcred-vector-")),
      "invalid.json",
    );
    try {
      fs.writeFileSync(malformed, '{"missing": }', "utf8");
      assert.throws(() => parseVector(malformed), SyntaxError);
    } finally {
      fs.rmSync(path.dirname(malformed), { recursive: true, force: true });
    }
  });
});
