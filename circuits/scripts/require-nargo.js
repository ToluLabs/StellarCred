// nargo preflight shared by the Node helpers in circuits/scripts/ (#1379).
//
// Call requireNargo() at the start of any command that runs nargo:
//
//   const { requireNargo } = require("./require-nargo");
//   requireNargo();
//
// With nargo on PATH it returns and the script runs exactly as before. Without
// it, it prints install instructions to stderr and exits with status 127, the
// shell's own status for "command not found", instead of letting
// execFileSync("nargo", ...) end the script with a raw ENOENT stack trace.
//
// The message is the same text require_nargo in require-nargo.sh prints, and
// NARGO_REQUIRED_VERSION matches build.sh and testvectors.js.
// test/circuit-scripts-require-nargo.test.js keeps them in step.

"use strict";

const { spawnSync } = require("child_process");
const path = require("path");

const NARGO_REQUIRED_VERSION = "1.0.0-beta.9";
const NARGO_INSTALL_URL = "https://noir-lang.org/docs/getting_started/noir_installation";
const NARGO_MISSING_EXIT_CODE = 127;

function defaultScriptName() {
  return process.argv[1] ? path.basename(process.argv[1]) : "this script";
}

function nargoMissingMessage(script = defaultScriptName()) {
  return [
    `error: ${script} needs nargo, the Noir compiler, but it is not on PATH.`,
    "",
    `StellarCred circuits are pinned to nargo ${NARGO_REQUIRED_VERSION}, the version the on-chain`,
    "verifier was built against. Install that exact version:",
    "",
    "  curl -sSfL https://raw.githubusercontent.com/noir-lang/noirup/main/install | bash",
    '  export PATH="$HOME/.nargo/bin:$PATH"',
    `  noirup -v ${NARGO_REQUIRED_VERSION}`,
    "",
    `Install guide: ${NARGO_INSTALL_URL}`,
    'Project setup: SETUP.md, section "Noir circuits (nargo + bb)"',
    "Then run `make doctor` to check the rest of the toolchain.",
    "",
  ].join("\n");
}

// True when a `nargo` executable can be started from PATH. Only a missing
// binary counts as absent: any other failure is left to the real nargo call,
// which reports it with nargo's own output.
function hasNargo(env = process.env) {
  const res = spawnSync("nargo", ["--version"], { env, stdio: "ignore", timeout: 30000 });
  return !(res.error && res.error.code === "ENOENT");
}

function requireNargo(script = defaultScriptName()) {
  if (hasNargo()) return;
  process.stderr.write(nargoMissingMessage(script));
  process.exit(NARGO_MISSING_EXIT_CODE);
}

module.exports = {
  NARGO_REQUIRED_VERSION,
  NARGO_INSTALL_URL,
  NARGO_MISSING_EXIT_CODE,
  nargoMissingMessage,
  hasNargo,
  requireNargo,
};
