const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const EDGE_VECTORS_DIR = path.join(REPO_ROOT, "circuits", "testvectors", "edge");
const PYTHON_EXECUTABLE = process.platform === "win32" ? "python" : "python3";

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
  // dependency solely for validating TOML test vectors. Windows runners expose
  // the interpreter as "python"; Unix runners expose it as "python3".
  const result = spawnSync(
    PYTHON_EXECUTABLE,
    ["-c", "import sys, tomllib; tomllib.loads(sys.stdin.read())"],
    { input: source, encoding: "utf8", timeout: 10_000 },
  );
  if (result.error) {
    throw new Error(
      `Unable to run ${PYTHON_EXECUTABLE} with Python 3.11+ to parse TOML: ${result.error.message}`,
    );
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
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "stellarcred-vector-"));
    const malformed = path.join(directory, "invalid.json");
    try {
      fs.writeFileSync(malformed, '{"missing": }', "utf8");
      assert.throws(() => parseVector(malformed), SyntaxError);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects malformed TOML vectors", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "stellarcred-vector-"));
    const malformed = path.join(directory, "invalid.toml");
    try {
      fs.writeFileSync(malformed, "key = [unterminated", "utf8");
      assert.throws(() => parseVector(malformed), /Invalid TOML|tomllib/i);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
