"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { describe, it } = require("node:test");

const ROOT = path.resolve(__dirname, "..");
const CIRCUIT_DIR = path.join(ROOT, "circuits", "fractional_ownership");

function parseProverToml(content) {
  const values = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    values[key] = val.replace(/^"|"$/g, "");
  }
  return values;
}

describe("Fractional ownership circuit (#1036)", () => {
  it("is registered in circuits/Nargo.toml workspace members", () => {
    const nargoWorkspace = fs.readFileSync(path.join(ROOT, "circuits", "Nargo.toml"), "utf8");
    assert.match(nargoWorkspace, /"fractional_ownership"/);
  });

  it("has valid Nargo.toml, src/main.nr, and Prover.toml files", () => {
    const pkgToml = fs.readFileSync(path.join(CIRCUIT_DIR, "Nargo.toml"), "utf8");
    assert.match(pkgToml, /name\s*=\s*"fractional_ownership"/);
    assert.match(pkgToml, /type\s*=\s*"bin"/);
    assert.match(pkgToml, /poseidon\s*=/);

    const mainNr = fs.readFileSync(path.join(CIRCUIT_DIR, "src", "main.nr"), "utf8");
    assert.match(mainNr, /fn main\(/);
    assert.match(mainNr, /assert\(salt != 0\)/);
    assert.match(mainNr, /assert\(asset_id != 0\)/);
    assert.match(mainNr, /Poseidon2::hash/);
    assert.match(mainNr, /verify_signature\(/);
    assert.match(mainNr, /assert_fractional_threshold\(/);
    assert.match(mainNr, /BPS_DENOMINATOR/);
    assert.match(mainNr, /#\[test\]/);
    assert.match(mainNr, /#\[test\(should_fail\)\]/);
  });

  it("Prover.toml satisfies all fractional ownership mathematical invariants", () => {
    const proverContent = fs.readFileSync(path.join(CIRCUIT_DIR, "Prover.toml"), "utf8");
    const inputs = parseProverToml(proverContent);

    const holdingBalance = BigInt(inputs.holding_balance);
    const salt = BigInt(inputs.salt);
    const assetId = BigInt(inputs.asset_id);
    const totalSupply = BigInt(inputs.total_supply);
    const minShareBps = BigInt(inputs.min_share_bps);
    const commitment = BigInt(inputs.commitment);

    assert.ok(salt > 0n, "salt must be non-zero");
    assert.ok(assetId > 0n, "asset_id must be non-zero");
    assert.ok(commitment > 0n, "commitment must be non-zero");
    assert.ok(totalSupply > 0n, "total_supply must be strictly positive");
    assert.ok(minShareBps <= 10000n, "min_share_bps must not exceed 10_000");
    assert.ok(holdingBalance <= totalSupply, "holding_balance must not exceed total_supply");
    assert.ok(
      holdingBalance * 10000n >= totalSupply * minShareBps,
      "Prover.toml holding must meet or exceed min_share_bps of total_supply",
    );
    assert.ok(inputs.issuer_x && inputs.issuer_x.startsWith("["), "issuer_x byte array required");
    assert.ok(inputs.issuer_y && inputs.issuer_y.startsWith("["), "issuer_y byte array required");
    assert.ok(inputs.sig && inputs.sig.startsWith("["), "sig byte array required");
  });

  it("is wired into CI circuit compilation and nargo test steps", () => {
    const ciYml = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
    const matches = ciYml.match(/fractional_ownership/g) || [];
    assert.ok(matches.length >= 2, "fractional_ownership should appear in both compile and test loops in ci.yml");
  });
});
