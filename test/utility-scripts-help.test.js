const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

const helpCommands = [
  ["bash", "scripts/benchmark-compare.sh", "--help"],
  ["bash", "scripts/benchmark.sh", "-h"],
  ["bash", "scripts/benchmark-with-provenance.sh", "--help"],
  ["bash", "scripts/ci-cache-helpers.sh", "-h"],
  ["bash", "scripts/check-page-client-size.sh", "--help"],
  [process.execPath, "scripts/check-circuit-release-consistency.mjs", "--help"],
  [process.execPath, "scripts/check-dev-env.mjs", "--help"],
  [process.execPath, "scripts/export-checksum.js", "-h"],
  [process.execPath, "scripts/verify-capabilities.mjs", "--help"],
  [process.execPath, "scripts/verify-provenance.mjs", "-h"],
];

describe("utility script help flags (#1384)", () => {
  for (const [executable, script, flag] of helpCommands) {
    it(`${script} ${flag} prints usage and exits successfully`, () => {
      const result = spawnSync(executable, [script, flag], {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 10_000,
      });

      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.match(`${result.stdout}${result.stderr}`, /usage/i);
    });
  }
});
