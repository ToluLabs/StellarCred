#!/usr/bin/env node
/**
 * check-dev-env.mjs — local pre-flight toolchain checker (#1383).
 *
 * Contributors setting up the monorepo can run this to quickly see whether
 * the build tools they need are installed and at a high-enough version:
 *
 *   node scripts/check-dev-env.mjs
 *
 * The script prints one line per tool (Node, npm, Rust/Cargo, Nargo) with the
 * detected version and a PASS / WARN / FAIL status, then exits non-zero if any
 * required tool is missing or below the minimum version.
 *
 * Runs with zero external dependencies using only Node.js built-ins.
 */

import { execFileSync } from "node:child_process";
import { argv, exit, stdout } from "node:process";

if (argv.includes("--help") || argv.includes("-h")) {
  console.log(`Usage: node scripts/check-dev-env.mjs

Check that the build tools required by the StellarCred monorepo are installed
and at or above the minimum supported version.

Prints one line per tool (Node.js, npm, Rust, Cargo, Nargo) with the detected
version and a PASS / WARN / FAIL status. Exits non-zero when a required tool is
missing or below the minimum version.

Options:
  --help, -h   Show this help message and exit.`);
  exit(0);
}

// Minimum versions required to build and test the monorepo.
//   - Node:   engines.node in package.json (>=18.17)
//   - npm:    ships with Node 18; require 9.x to match.
//   - Rust:   pinned in rust-toolchain.toml (1.93.1) for reproducible WASM.
//   - Cargo:  released alongside the Rust toolchain, so same minimum.
//   - Nargo:  pinned in circuits/scripts/require-nargo.sh (1.0.0-beta.9).
const MINIMUM_VERSIONS = {
  node: "18.17.0",
  npm: "9.0.0",
  rust: "1.93.1",
  cargo: "1.93.1",
  nargo: "1.0.0-beta.9",
};

const TOOLS = [
  {
    name: "Node.js",
    key: "node",
    command: "node",
    args: ["--version"],
    required: true,
  },
  {
    name: "npm",
    key: "npm",
    command: "npm",
    args: ["--version"],
    required: true,
  },
  {
    name: "Rust",
    key: "rust",
    command: "rustc",
    args: ["--version"],
    required: true,
  },
  {
    name: "Cargo",
    key: "cargo",
    command: "cargo",
    args: ["--version"],
    required: true,
  },
  {
    name: "Nargo",
    key: "nargo",
    command: "nargo",
    args: ["--version"],
    required: false,
  },
];

/**
 * Compare two dotted version strings. Returns a negative number if `a < b`,
 * zero if equal, positive if `a > b`. Pre-release suffixes (e.g. `-beta.9`)
 * are stripped before comparison so that `1.0.0-beta.9` compares as `1.0.0`.
 */
function compareVersions(a, b) {
  const pa = a.replace(/-.*$/, "").split(".").map(Number);
  const pb = b.replace(/-.*$/, "").split(".").map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

/** Extract a version number from a tool's `--version` output. */
function parseVersion(output) {
  const match = output.trim().match(/(\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?)/);
  return match ? match[1] : null;
}

function run(tool) {
  try {
    const output = execFileSync(tool.command, tool.args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return parseVersion(output);
  } catch {
    return null;
  }
}

const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";
const useColor = stdout.isTTY;

const colorize = (code, text) => (useColor ? `${code}${text}${RESET}` : text);

const results = TOOLS.map((tool) => {
  const version = run(tool);
  const minimum = MINIMUM_VERSIONS[tool.key];

  if (!version) {
    return {
      tool,
      version: null,
      status: tool.required ? "FAIL" : "WARN",
      message: tool.required
        ? `not found (required >= ${minimum})`
        : `not found (optional, recommended >= ${minimum})`,
    };
  }

  const ok = compareVersions(version, minimum) >= 0;
  return {
    tool,
    version,
    status: ok ? "PASS" : tool.required ? "FAIL" : "WARN",
    message: ok
      ? `>= ${minimum}`
      : `below minimum ${minimum}`,
  };
});

console.log("StellarCred dev environment check\n");

const nameWidth = Math.max(...TOOLS.map((t) => t.name.length));
for (const r of results) {
  const statusColor =
    r.status === "PASS" ? GREEN : r.status === "WARN" ? YELLOW : RED;
  const label = r.version ?? "—";
  console.log(
    `${r.tool.name.padEnd(nameWidth)}  ${label.padEnd(18)} ` +
      `${colorize(statusColor, r.status)}  ${r.message}`,
  );
}

const failed = results.filter((r) => r.status === "FAIL");
const warned = results.filter((r) => r.status === "WARN");

console.log("");
if (failed.length > 0) {
  console.log(
    colorize(
      RED,
      `${failed.length} required tool(s) missing or below minimum version.`,
    ),
  );
  console.log("Install the missing tools before building or running tests.");
} else if (warned.length > 0) {
  console.log(
    colorize(
      YELLOW,
      `${warned.length} optional tool(s) missing or below minimum version.`,
    ),
  );
  console.log("Core toolchain is ready; optional tools may be needed for some tasks.");
} else {
  console.log(colorize(GREEN, "All required tools are installed and up to date."));
}

exit(failed.length > 0 ? 1 : 0);
