// The circuit helper scripts fail fast with install instructions when nargo is
// missing, and run unchanged when it is installed (#1379).
//
// Each test runs a script with every PATH entry that holds a `nargo` removed
// and HOME pointed at an empty directory (the scripts also look in
// ~/.nargo/bin), so the result is the same whether or not the machine running
// the suite has Noir installed.

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const REPO_ROOT = path.join(__dirname, "..");
const SCRIPTS = path.join(REPO_ROOT, "circuits", "scripts");
const SHELL_HELPER = path.join(SCRIPTS, "require-nargo.sh");

const {
  NARGO_REQUIRED_VERSION,
  NARGO_INSTALL_URL,
  NARGO_MISSING_EXIT_CODE,
  nargoMissingMessage,
} = require("../circuits/scripts/require-nargo");
const { NOIR_VERSION } = require("../circuits/scripts/testvectors");

const NO_BASH = process.platform === "win32" && "needs bash and an executable nargo stub";
// edge_vectors.js and fuzz_circuits.js load sign.js, which needs the frontend's
// @noble/curves (`pnpm install` in frontend/).
const NO_NOBLE =
  ![
    path.join(REPO_ROOT, "frontend", "node_modules", "@noble", "curves"),
    path.join(REPO_ROOT, "node_modules", "@noble", "curves"),
  ].some((p) => fs.existsSync(p)) && "frontend dependencies are not installed";

let tmp;
let emptyHome;
let stubBin;

function pathWithoutNargo() {
  return (process.env.PATH || "")
    .split(path.delimiter)
    .filter((dir) => dir && !fs.existsSync(path.join(dir, "nargo")))
    .join(path.delimiter);
}

function envWithoutNargo() {
  return { ...process.env, PATH: pathWithoutNargo(), HOME: emptyHome };
}

function envWithStubNargo() {
  return { ...envWithoutNargo(), PATH: stubBin + path.delimiter + pathWithoutNargo() };
}

function run(cmd, args, env) {
  return spawnSync(cmd, args, { cwd: REPO_ROOT, env, encoding: "utf8", timeout: 60000 });
}

function snapshot(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "require-nargo-"));
  emptyHome = path.join(tmp, "home");
  stubBin = path.join(tmp, "bin");
  fs.mkdirSync(emptyHome);
  fs.mkdirSync(stubBin);
  const stub = path.join(stubBin, "nargo");
  fs.writeFileSync(stub, `#!/bin/sh\necho "nargo version = ${NARGO_REQUIRED_VERSION}"\n`);
  fs.chmodSync(stub, 0o755);
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("nargo preflight for circuits/scripts (#1379)", () => {
  describe("message", () => {
    it("names the script, the pinned version, the install commands and an install link", () => {
      const msg = nargoMissingMessage("gen_inputs.sh");
      assert.match(
        msg,
        /^error: gen_inputs\.sh needs nargo, the Noir compiler, but it is not on PATH\./,
      );
      assert.ok(msg.includes(`noirup -v ${NARGO_REQUIRED_VERSION}`));
      assert.ok(msg.includes("https://raw.githubusercontent.com/noir-lang/noirup/main/install"));
      assert.ok(msg.includes(`Install guide: ${NARGO_INSTALL_URL}`));
      assert.ok(msg.endsWith("\n"));
    });

    it("pins the same nargo version as build.sh, testvectors.js and require-nargo.sh", () => {
      assert.strictEqual(
        NARGO_REQUIRED_VERSION,
        NOIR_VERSION,
        "bump NARGO_REQUIRED_VERSION in circuits/scripts/require-nargo.{js,sh} with the other pins",
      );
      const buildSh = fs.readFileSync(path.join(SCRIPTS, "build.sh"), "utf8");
      assert.ok(buildSh.includes(`NOIR_VERSION="${NARGO_REQUIRED_VERSION}"`));
      const helper = fs.readFileSync(SHELL_HELPER, "utf8");
      assert.ok(helper.includes(`NARGO_REQUIRED_VERSION="${NARGO_REQUIRED_VERSION}"`));
      assert.ok(helper.includes(`NARGO_INSTALL_URL="${NARGO_INSTALL_URL}"`));
      assert.ok(helper.includes(`NARGO_MISSING_EXIT_CODE=${NARGO_MISSING_EXIT_CODE}`));
    });
  });

  describe("require-nargo.sh", { skip: NO_BASH }, () => {
    // bash -c sets $0 to "probe.sh", the name require_nargo reports.
    const probe = 'source "$1"; require_nargo; echo after-check';

    it("prints the shared message and exits 127 when nargo is missing", () => {
      const res = run("bash", ["-c", probe, "probe.sh", SHELL_HELPER], envWithoutNargo());
      assert.strictEqual(res.status, NARGO_MISSING_EXIT_CODE);
      assert.strictEqual(res.stderr, nargoMissingMessage("probe.sh"));
      assert.strictEqual(res.stdout, "");
    });

    it("returns silently when nargo is on PATH", () => {
      const res = run("bash", ["-c", probe, "probe.sh", SHELL_HELPER], envWithStubNargo());
      assert.strictEqual(res.status, 0, res.stderr);
      assert.strictEqual(res.stderr, "");
      assert.strictEqual(res.stdout, "after-check\n");
    });
  });

  describe("require-nargo.js", { skip: NO_BASH }, () => {
    const probe = 'require(process.argv[1]).requireNargo("probe.js"); console.log("after-check");';
    const helper = path.join(SCRIPTS, "require-nargo.js");

    it("prints the shared message and exits 127 when nargo is missing", () => {
      const res = run(process.execPath, ["-e", probe, helper], envWithoutNargo());
      assert.strictEqual(res.status, NARGO_MISSING_EXIT_CODE);
      assert.strictEqual(res.stderr, nargoMissingMessage("probe.js"));
      assert.strictEqual(res.stdout, "");
    });

    it("returns silently when nargo is on PATH", () => {
      const res = run(process.execPath, ["-e", probe, helper], envWithStubNargo());
      assert.strictEqual(res.status, 0, res.stderr);
      assert.strictEqual(res.stderr, "");
      assert.strictEqual(res.stdout, "after-check\n");
    });
  });

  describe("helper scripts without nargo", { skip: NO_BASH }, () => {
    it("gen_inputs.sh stops before rewriting any Prover.toml", () => {
      const witnesses = ["commit", "kyc_proof", "age_proof"].map((c) =>
        path.join(REPO_ROOT, "circuits", c, "Prover.toml"),
      );
      const before = witnesses.map(snapshot);
      const res = run("bash", [path.join(SCRIPTS, "gen_inputs.sh")], envWithoutNargo());
      assert.strictEqual(res.status, NARGO_MISSING_EXIT_CODE);
      assert.strictEqual(res.stderr, nargoMissingMessage("gen_inputs.sh"));
      assert.strictEqual(res.stdout, "");
      assert.deepStrictEqual(witnesses.map(snapshot), before);
    });

    it("build.sh stops before generating inputs or building", () => {
      const res = run("bash", [path.join(SCRIPTS, "build.sh")], envWithoutNargo());
      assert.strictEqual(res.status, NARGO_MISSING_EXIT_CODE);
      assert.strictEqual(res.stderr, nargoMissingMessage("build.sh"));
      assert.strictEqual(res.stdout, "");
    });

    it("testvectors.js reports the missing binary instead of an ENOENT stack trace", () => {
      const script = path.join(SCRIPTS, "testvectors.js");
      const res = run(process.execPath, [script, "check", "kyc_proof"], envWithoutNargo());
      assert.strictEqual(res.status, NARGO_MISSING_EXIT_CODE);
      assert.strictEqual(res.stderr, nargoMissingMessage("testvectors.js"));
    });

    it("edge_vectors.js execute reports the missing binary", { skip: NO_NOBLE }, () => {
      const script = path.join(SCRIPTS, "edge_vectors.js");
      const res = run(process.execPath, [script, "execute"], envWithoutNargo());
      assert.strictEqual(res.status, NARGO_MISSING_EXIT_CODE);
      assert.strictEqual(res.stderr, nargoMissingMessage("edge_vectors.js"));
    });

    it("fuzz_circuits.js reports the missing binary", { skip: NO_NOBLE }, () => {
      const script = path.join(SCRIPTS, "fuzz_circuits.js");
      const res = run(process.execPath, [script, "--iterations", "1"], envWithoutNargo());
      assert.strictEqual(res.status, NARGO_MISSING_EXIT_CODE);
      assert.strictEqual(res.stderr, nargoMissingMessage("fuzz_circuits.js"));
    });
  });

  // A new helper that shells out to nargo must check for it first. Exempt are
  // the check itself and track-constraints.js, which falls back to committed
  // baselines when nargo is absent, on purpose, so it runs without Noir.
  it("every circuits/scripts helper that runs nargo checks for it first", () => {
    const EXEMPT = new Set(["require-nargo.sh", "require-nargo.js", "track-constraints.js"]);
    const runsNargo = {
      ".sh": /^[^#\n]*\bnargo\s+(compile|execute|test|info|prove)\b/m,
      ".js": /\b(execFileSync|execSync|spawnSync|spawn|exec|run)\(\s*["'`]nargo\b/,
    };
    const checks = { ".sh": /^\s*require_nargo\b/m, ".js": /\brequireNargo\(\)/ };
    const missing = fs
      .readdirSync(SCRIPTS)
      .filter((f) => runsNargo[path.extname(f)] && !f.endsWith(".test.js") && !EXEMPT.has(f))
      .filter((f) => {
        const src = fs.readFileSync(path.join(SCRIPTS, f), "utf8");
        const ext = path.extname(f);
        return runsNargo[ext].test(src) && !checks[ext].test(src);
      });
    assert.deepStrictEqual(missing, [], `call require_nargo / requireNargo() in: ${missing}`);
  });
});
