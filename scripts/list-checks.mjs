#!/usr/bin/env node
/**
 * Print the repository's canonical test, lint, build, and formatting checks.
 *
 * Keep these entries aligned with the workspace targets in the root Makefile.
 * This script intentionally uses only Node.js built-ins so contributors can
 * run it without installing project dependencies.
 */

const sections = [
  {
    name: "Frontend",
    checks: [
      ["Tests", "make test-frontend"],
      ["Lint and typecheck", "make lint-frontend"],
      ["Production build", "make build-frontend"],
      ["Formatting check", "cd frontend && pnpm format:check"],
    ],
  },
  {
    name: "SDK",
    checks: [
      ["Typecheck and integration tests", "make test-sdk"],
      ["Full SDK unit tests", "cd frontend/packages/sdk && pnpm test"],
      ["Build", "cd frontend/packages/sdk && pnpm build"],
    ],
  },
  {
    name: "Indexer",
    checks: [
      ["Tests", "make test-indexer"],
      ["Lint", "make lint-indexer"],
      ["Build", "make build-indexer"],
      ["Environment consistency", "cd services/indexer && npm run check-env"],
    ],
  },
  {
    name: "Soroban contracts",
    checks: [
      ["Tests", "make test-contracts"],
      ["Clippy (warnings are errors)", "make lint-contracts"],
      ["WASM release build", "make build-contracts"],
      ["Rust formatting", "make fmt"],
    ],
  },
  {
    name: "Noir circuits",
    checks: [
      ["Compile circuits and verify VK artifacts", "make compile-circuits"],
    ],
  },
  {
    name: "Integration examples",
    checks: [
      ["Typecheck and test canonical + TypeScript examples", "make test-example"],
    ],
  },
];

console.log("StellarCred workspace checks");
console.log("============================");
console.log("Run a command from the repository root. Required toolchains are documented in SETUP.md.");
console.log("");

for (const section of sections) {
  console.log(section.name);
  console.log("-".repeat(section.name.length));
  for (const [label, command] of section.checks) {
    console.log(`  ${label.padEnd(39)} ${command}`);
  }
  console.log("");
}

console.log("Complete CI-oriented shortcuts");
console.log("------------------------------");
console.log("  make test    Run contract, frontend, indexer, and example tests");
console.log("  make lint    Run contract Clippy, frontend lint/typecheck, and indexer lint");
console.log("  make build   Build contracts, frontend, and indexer");
console.log("  make all     Run build, test, and lint");
