#!/usr/bin/env node
// check-wasm-size.mjs — Enforce Soroban contract WASM binary size budgets (#1109).
//
// Asserts that each compiled contract WASM artifact remains within its
// configured byte ceiling (default: 65,536 bytes / 64 KiB, matching Soroban's
// contract deployment size budget) and emits warnings when a binary approaches
// the ceiling (default: >= 90% utilization).
//
// Usage:
//   node scripts/check-wasm-size.mjs [options]
//
// Options:
//   --wasm-dir <dir>      Directory containing compiled *.wasm files
//                         (default: target/wasm32v1-none/release)
//   --max-bytes <n>       Default maximum allowed WASM size in bytes
//                         (default: 65536 = 64 KiB)
//   --warn-ratio <r>      Warning threshold ratio in (0, 1] (default: 0.9)
//   --contracts <csv>     Comma-separated contract names to check
//                         (default: credential_verifier,gated_pool,issuer_registry,proof_registry)
//   --budget-file <file>  Optional JSON file with per-contract maxBytes overrides
//   --report <file>       Optional path to write a machine-readable JSON report
//   --help, -h            Show this help message

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");
export const DEFAULT_WASM_DIR = "target/wasm32v1-none/release";
export const DEFAULT_MAX_BYTES = 65_536; // 64 KiB Soroban deployment budget ceiling
export const DEFAULT_WARN_RATIO = 0.9;
export const DEFAULT_CONTRACTS = [
  "credential_verifier",
  "gated_pool",
  "issuer_registry",
  "proof_registry",
];

export function formatBytes(bytes) {
  const kib = (bytes / 1024).toFixed(2);
  return `${bytes.toLocaleString("en-US")} B (${kib} KiB)`;
}

export function usage() {
  return [
    "Usage: node scripts/check-wasm-size.mjs [options]",
    "",
    "Options:",
    `  --wasm-dir <dir>      Directory containing compiled *.wasm files (default: ${DEFAULT_WASM_DIR})`,
    `  --max-bytes <n>       Default maximum allowed WASM size in bytes (default: ${DEFAULT_MAX_BYTES})`,
    `  --warn-ratio <r>      Warning threshold ratio in (0, 1] (default: ${DEFAULT_WARN_RATIO})`,
    `  --contracts <csv>     Comma-separated contract names (default: ${DEFAULT_CONTRACTS.join(",")})`,
    "  --budget-file <file>  Optional JSON file with per-contract maxBytes overrides",
    "  --report <file>       Optional JSON report output path",
    "  --help, -h            Show this message",
  ].join("\n");
}

export function parseArgs(argv) {
  const options = {
    wasmDir: path.join(DEFAULT_ROOT, DEFAULT_WASM_DIR),
    maxBytes: DEFAULT_MAX_BYTES,
    warnRatio: DEFAULT_WARN_RATIO,
    contracts: [...DEFAULT_CONTRACTS],
    budgetFile: null,
    report: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }

    const next = argv[i + 1];
    if (
      arg === "--wasm-dir" ||
      arg === "--max-bytes" ||
      arg === "--warn-ratio" ||
      arg === "--contracts" ||
      arg === "--budget-file" ||
      arg === "--report"
    ) {
      if (!next || next.startsWith("--")) {
        throw new Error(`${arg} requires a value`);
      }
      i += 1;

      if (arg === "--wasm-dir") {
        options.wasmDir = path.resolve(next);
      } else if (arg === "--max-bytes") {
        const parsed = Number(next);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw new Error(`--max-bytes must be a positive integer, got: ${next}`);
        }
        options.maxBytes = parsed;
      } else if (arg === "--warn-ratio") {
        const parsed = Number(next);
        if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
          throw new Error(`--warn-ratio must be a number in (0, 1], got: ${next}`);
        }
        options.warnRatio = parsed;
      } else if (arg === "--contracts") {
        const list = next
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        if (list.length === 0) {
          throw new Error("--contracts must specify at least one contract name");
        }
        options.contracts = list;
      } else if (arg === "--budget-file") {
        options.budgetFile = path.resolve(next);
      } else if (arg === "--report") {
        options.report = path.resolve(next);
      }
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  return options;
}

export function loadBudgetOverrides(budgetFile) {
  if (!budgetFile) {
    return { defaultMaxBytes: null, warnRatio: null, contracts: {} };
  }
  const raw = JSON.parse(readFileSync(budgetFile, "utf8"));
  if (!raw || typeof raw !== "object") {
    throw new Error(`Invalid budget file ${budgetFile}: expected JSON object`);
  }

  const defaultMaxBytes =
    raw.defaultMaxBytes !== undefined ? Number(raw.defaultMaxBytes) : null;
  if (defaultMaxBytes !== null && (!Number.isInteger(defaultMaxBytes) || defaultMaxBytes <= 0)) {
    throw new Error(`Invalid defaultMaxBytes in ${budgetFile}: ${raw.defaultMaxBytes}`);
  }

  const warnRatio = raw.warnRatio !== undefined ? Number(raw.warnRatio) : null;
  if (warnRatio !== null && (!Number.isFinite(warnRatio) || warnRatio <= 0 || warnRatio > 1)) {
    throw new Error(`Invalid warnRatio in ${budgetFile}: ${raw.warnRatio}`);
  }

  const contracts = {};
  if (raw.contracts && typeof raw.contracts === "object") {
    for (const [name, entry] of Object.entries(raw.contracts)) {
      const limit = typeof entry === "number" ? entry : Number(entry?.maxBytes);
      if (!Number.isInteger(limit) || limit <= 0) {
        throw new Error(`Invalid maxBytes for contract "${name}" in ${budgetFile}`);
      }
      contracts[name] = limit;
    }
  }

  return { defaultMaxBytes, warnRatio, contracts };
}

export function checkWasmSizes({
  wasmDir,
  contracts = DEFAULT_CONTRACTS,
  maxBytes = DEFAULT_MAX_BYTES,
  warnRatio = DEFAULT_WARN_RATIO,
  contractBudgets = {},
}) {
  const results = [];
  let failCount = 0;
  let warnCount = 0;

  for (const name of contracts) {
    const fileName = name.endsWith(".wasm") ? name : `${name}.wasm`;
    const contractName = fileName.replace(/\.wasm$/, "");
    const filePath = path.join(wasmDir, fileName);
    const budgetBytes = contractBudgets[contractName] ?? maxBytes;
    const warnBytes = Math.floor(budgetBytes * warnRatio);

    if (!existsSync(filePath)) {
      failCount += 1;
      results.push({
        contract: contractName,
        file: filePath,
        sizeBytes: null,
        budgetBytes,
        warnBytes,
        utilizationPct: null,
        remainingBytes: null,
        status: "missing",
        message: `WASM artifact not found: ${filePath}`,
      });
      continue;
    }

    const sizeBytes = statSync(filePath).size;
    const utilizationPct = Number(((sizeBytes / budgetBytes) * 100).toFixed(2));
    const remainingBytes = budgetBytes - sizeBytes;

    let status = "ok";
    let message = `${contractName}: ${formatBytes(sizeBytes)} / ${formatBytes(budgetBytes)} (${utilizationPct}%)`;

    if (sizeBytes > budgetBytes) {
      status = "fail";
      failCount += 1;
      message = `${contractName} WASM (${formatBytes(sizeBytes)}) exceeds budget ceiling of ${formatBytes(budgetBytes)} by ${formatBytes(sizeBytes - budgetBytes)}`;
    } else if (sizeBytes >= warnBytes) {
      status = "warn";
      warnCount += 1;
      message = `${contractName} WASM (${formatBytes(sizeBytes)}) is at ${utilizationPct}% of its ${formatBytes(budgetBytes)} budget ceiling (${formatBytes(remainingBytes)} remaining)`;
    }

    results.push({
      contract: contractName,
      file: filePath,
      sizeBytes,
      budgetBytes,
      warnBytes,
      utilizationPct,
      remainingBytes,
      status,
      message,
    });
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    wasmDir,
    defaultBudgetBytes: maxBytes,
    warnRatio,
    status: failCount === 0 ? "pass" : "fail",
    summary: {
      total: results.length,
      passed: results.filter((r) => r.status === "ok").length,
      warned: warnCount,
      failed: failCount,
    },
    contracts: results,
  };
}

function escapeAnnotation(msg) {
  return String(msg).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function writeStepSummary(report) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;

  const lines = [
    "### Soroban Contract WASM Size Budget",
    "",
    "| Contract | Size | Budget | Utilization | Remaining | Status |",
    "|:---|---:|---:|---:|---:|:---:|",
  ];
  for (const c of report.contracts) {
    const sizeStr = c.sizeBytes === null ? "MISSING" : formatBytes(c.sizeBytes);
    const budgetStr = formatBytes(c.budgetBytes);
    const utilStr = c.utilizationPct === null ? "-" : `${c.utilizationPct.toFixed(1)}%`;
    const remStr = c.remainingBytes === null ? "-" : formatBytes(c.remainingBytes);
    const badge = c.status === "ok" ? "PASS" : c.status === "warn" ? "WARN" : "FAIL";
    lines.push(`| \`${c.contract}\` | ${sizeStr} | ${budgetStr} | ${utilStr} | ${remStr} | ${badge} |`);
  }
  lines.push("");
  try {
    appendFileSync(summaryPath, `${lines.join("\n")}\n`, "utf8");
  } catch {
    // Non-fatal if summary path is unwritable.
  }
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error(usage());
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    console.log(usage());
    return;
  }

  let overrides = { defaultMaxBytes: null, warnRatio: null, contracts: {} };
  if (options.budgetFile) {
    try {
      overrides = loadBudgetOverrides(options.budgetFile);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 2;
      return;
    }
  }

  const report = checkWasmSizes({
    wasmDir: options.wasmDir,
    contracts: options.contracts,
    maxBytes: overrides.defaultMaxBytes ?? options.maxBytes,
    warnRatio: overrides.warnRatio ?? options.warnRatio,
    contractBudgets: overrides.contracts,
  });

  if (options.report) {
    mkdirSync(path.dirname(options.report), { recursive: true });
    writeFileSync(options.report, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  console.log(`Contract WASM size budget check (${report.contracts.length} contract(s))`);
  for (const entry of report.contracts) {
    if (entry.status === "ok") {
      console.log(`  OK   ${entry.message}`);
    } else if (entry.status === "warn") {
      console.warn(`  WARN ${entry.message}`);
      if (process.env.GITHUB_ACTIONS) {
        console.warn(`::warning::${escapeAnnotation(entry.message)}`);
      }
    } else {
      console.error(`  FAIL ${entry.message}`);
      if (process.env.GITHUB_ACTIONS) {
        console.error(`::error::${escapeAnnotation(entry.message)}`);
      }
    }
  }

  writeStepSummary(report);

  if (report.status === "pass") {
    console.log("RESULT: PASS");
    return;
  }

  console.error(`RESULT: FAIL (${report.summary.failed} contract(s) failed WASM size budget check)`);
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
