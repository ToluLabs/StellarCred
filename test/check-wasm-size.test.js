"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, it } = require("node:test");

const ROOT = path.resolve(__dirname, "..");
const SCRIPT = path.join(ROOT, "scripts", "check-wasm-size.mjs");

function makeWasmDir(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wasm-size-check-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, size] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), Buffer.alloc(size));
  }
  return dir;
}

function runScript(args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

describe("Contract WASM size budget check (#1109)", () => {
  it("passes when all contract WASMs are comfortably within the 64 KiB ceiling", (t) => {
    const dir = makeWasmDir(t, {
      "credential_verifier.wasm": 42_000,
      "gated_pool.wasm": 18_500,
      "issuer_registry.wasm": 12_000,
      "proof_registry.wasm": 15_000,
    });
    const reportPath = path.join(dir, "report.json");

    const res = runScript(["--wasm-dir", dir, "--report", reportPath]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /RESULT: PASS/);

    const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    assert.equal(report.status, "pass");
    assert.equal(report.summary.total, 4);
    assert.equal(report.summary.passed, 4);
    assert.equal(report.summary.warned, 0);
    assert.equal(report.summary.failed, 0);
  });

  it("passes at exact budget ceiling boundary (65,536 bytes) with warning", (t) => {
    const dir = makeWasmDir(t, {
      "credential_verifier.wasm": 65_536,
      "gated_pool.wasm": 10_000,
      "issuer_registry.wasm": 10_000,
      "proof_registry.wasm": 10_000,
    });
    const reportPath = path.join(dir, "report.json");

    const res = runScript(["--wasm-dir", dir, "--report", reportPath], { GITHUB_ACTIONS: "true" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /::warning::credential_verifier WASM/);

    const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    assert.equal(report.status, "pass");
    assert.equal(report.summary.warned, 1);
    assert.equal(report.summary.failed, 0);
    const entry = report.contracts.find((c) => c.contract === "credential_verifier");
    assert.equal(entry.status, "warn");
    assert.equal(entry.remainingBytes, 0);
  });

  it("fails when a contract WASM exceeds the budget ceiling by 1 byte", (t) => {
    const dir = makeWasmDir(t, {
      "credential_verifier.wasm": 65_537,
      "gated_pool.wasm": 10_000,
      "issuer_registry.wasm": 10_000,
      "proof_registry.wasm": 10_000,
    });
    const reportPath = path.join(dir, "report.json");

    const res = runScript(["--wasm-dir", dir, "--report", reportPath], { GITHUB_ACTIONS: "true" });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /::error::credential_verifier WASM.*exceeds budget ceiling/);
    assert.match(res.stderr, /RESULT: FAIL/);

    const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    assert.equal(report.status, "fail");
    assert.equal(report.summary.failed, 1);
    const entry = report.contracts.find((c) => c.contract === "credential_verifier");
    assert.equal(entry.status, "fail");
    assert.equal(entry.remainingBytes, -1);
  });

  it("fails when an expected contract WASM artifact is missing", (t) => {
    const dir = makeWasmDir(t, {
      "credential_verifier.wasm": 20_000,
      "gated_pool.wasm": 10_000,
    });

    const res = runScript(["--wasm-dir", dir]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /WASM artifact not found.*issuer_registry\.wasm/);
    assert.match(res.stderr, /WASM artifact not found.*proof_registry\.wasm/);
  });

  it("supports per-contract budget overrides via --budget-file", (t) => {
    const dir = makeWasmDir(t, {
      "credential_verifier.wasm": 50_000,
      "gated_pool.wasm": 25_000,
    });
    const budgetFile = path.join(dir, "budgets.json");
    fs.writeFileSync(
      budgetFile,
      JSON.stringify({
        defaultMaxBytes: 30_000,
        warnRatio: 0.9,
        contracts: {
          credential_verifier: { maxBytes: 60_000 },
        },
      }),
    );

    const res = runScript([
      "--wasm-dir",
      dir,
      "--contracts",
      "credential_verifier,gated_pool",
      "--budget-file",
      budgetFile,
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /RESULT: PASS/);
  });

  it("rejects invalid CLI arguments with exit code 2", () => {
    const res = runScript(["--max-bytes", "0"]);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--max-bytes must be a positive integer/);

    const badWarn = runScript(["--warn-ratio", "1.5"]);
    assert.equal(badWarn.status, 2);
    assert.match(badWarn.stderr, /--warn-ratio must be a number/);
  });

  it("is wired into contracts-ci.yml and ci.yml workflows", () => {
    const contractsCi = fs.readFileSync(
      path.join(ROOT, ".github", "workflows", "contracts-ci.yml"),
      "utf8",
    );
    const mainCi = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
    assert.match(contractsCi, /scripts\/check-wasm-size\.mjs/);
    assert.match(mainCi, /scripts\/check-wasm-size\.mjs/);
  });
});
