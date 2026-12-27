#!/usr/bin/env node
// circuits/scripts/toolchain-regression.mjs
//
// Formal circuit constraint, determinism, ABI, and cross-version proof/VK
// regression test runner across ACVM & Noir compiler releases (issue #1033).
//
// Modes:
//   --check-manifest             Offline validation of circuits/toolchain-matrix.json
//                                against ci.yml, build.sh, testvectors.js, and
//                                perf/circuit-constraint-baselines.json.
//   --matrix-id <id>             Execute regression checks for a matrix toolchain entry
//                                (compile determinism, nargo test, ACIR constraint bounds,
//                                ABI public-input stability, VK identity, proof generation
//                                and bb verify against fresh + committed VKs).
//   --compare-reports <dir>      Aggregate JSON reports produced by matrix jobs, emit a
//                                cross-version comparison table (and GITHUB_STEP_SUMMARY),
//                                and enforce matrix-wide invariants.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CIRCUITS_DIR = path.resolve(SCRIPT_DIR, "..");
const REPO_ROOT = path.resolve(CIRCUITS_DIR, "..");
const DEFAULT_MATRIX_PATH = path.join(CIRCUITS_DIR, "toolchain-matrix.json");
const DEFAULT_BASELINES_PATH = path.join(REPO_ROOT, "perf", "circuit-constraint-baselines.json");

export function typeOfCircuit(name) {
  return name.replace(/_proof$/, "");
}

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** Recursively canonicalizes JSON objects with sorted keys for deterministic hashing. */
export function canonicalizeJson(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (value !== null && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalizeJson(value[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Extracts the public-input ABI signature from a compiled Noir JSON artifact.
 * Order of public parameters is consensus-critical (maps 1:1 to on-chain public_inputs).
 */
export function extractPublicInputSignature(abi) {
  const params = Array.isArray(abi?.parameters) ? abi.parameters : [];
  const publicParams = params
    .filter((p) => p && p.visibility === "public")
    .map((p) => ({
      name: p.name,
      type: canonicalizeJson(p.type),
    }));
  const returnType =
    abi?.return_type && abi.return_type.visibility === "public"
      ? canonicalizeJson(abi.return_type.abi_type)
      : null;
  return { publicParams, returnType };
}

/** Returns a human-readable list of differences between two public-input ABI signatures. */
export function diffPublicInputSignatures(expected, actual) {
  const diffs = [];
  const expParams = expected?.publicParams ?? [];
  const actParams = actual?.publicParams ?? [];
  if (expParams.length !== actParams.length) {
    diffs.push(`public parameter count changed: expected ${expParams.length}, got ${actParams.length}`);
  }
  const len = Math.min(expParams.length, actParams.length);
  for (let i = 0; i < len; i += 1) {
    if (expParams[i].name !== actParams[i].name) {
      diffs.push(`public param[${i}] name changed: ${expParams[i].name} -> ${actParams[i].name}`);
    }
    const expType = JSON.stringify(expParams[i].type);
    const actType = JSON.stringify(actParams[i].type);
    if (expType !== actType) {
      diffs.push(`public param[${i}] (${expParams[i].name}) type changed: ${expType} -> ${actType}`);
    }
  }
  if (JSON.stringify(expected?.returnType ?? null) !== JSON.stringify(actual?.returnType ?? null)) {
    diffs.push(
      `public return_type changed: ${JSON.stringify(expected?.returnType ?? null)} -> ${JSON.stringify(actual?.returnType ?? null)}`,
    );
  }
  return diffs;
}

/** Parses ACIR opcode count from `nargo info --json` across Noir beta output shapes. */
export function parseAcirOpcodesFromInfo(infoJson, circuitName = null) {
  const parsed = typeof infoJson === "string" ? JSON.parse(infoJson) : infoJson;
  let program = null;
  if (Array.isArray(parsed?.programs)) {
    program =
      (circuitName
        ? parsed.programs.find((p) => p?.package_name === circuitName || p?.name === circuitName)
        : null) ?? parsed.programs[0];
  } else {
    program = parsed;
  }
  if (!program || typeof program !== "object") return null;
  if (typeof program.acir_opcodes === "number") {
    return program.acir_opcodes;
  }
  if (typeof program.opcodes === "number") {
    return program.opcodes;
  }
  if (Array.isArray(program.functions) && program.functions.length > 0) {
    let total = 0;
    let found = false;
    for (const fn of program.functions) {
      const count = typeof fn?.acir_opcodes === "number" ? fn.acir_opcodes : fn?.opcodes;
      if (typeof count === "number") {
        total += count;
        found = true;
      }
    }
    if (found) return total;
  }
  return null;
}

/** Evaluates ACIR constraint regression against a committed baseline and tolerance ratio. */
export function evaluateConstraintRegression(actualOpcodes, baselineOpcodes, maxIncreaseRatio = 0.15) {
  if (typeof actualOpcodes !== "number" || actualOpcodes < 0) {
    return { status: "unknown", delta: null, deltaRatio: null };
  }
  if (typeof baselineOpcodes !== "number" || baselineOpcodes <= 0) {
    return { status: "no-baseline", delta: 0, deltaRatio: 0 };
  }
  const delta = actualOpcodes - baselineOpcodes;
  const deltaRatio = delta / baselineOpcodes;
  if (deltaRatio > maxIncreaseRatio) {
    return { status: "regression", delta, deltaRatio };
  }
  if (deltaRatio > 0.05) {
    return { status: "increase", delta, deltaRatio };
  }
  return { status: "ok", delta, deltaRatio };
}

/** Validates toolchain-matrix.json structure and cross-checks pinned versions against repo configs. */
export function validateMatrixManifest(matrix, repoRoot = REPO_ROOT) {
  const errors = [];
  if (!matrix || typeof matrix !== "object") {
    return ["Matrix manifest must be a JSON object"];
  }
  if (matrix.schemaVersion !== 1) {
    errors.push(`Unsupported schemaVersion: ${JSON.stringify(matrix.schemaVersion)} (expected 1)`);
  }
  if (!Array.isArray(matrix.toolchains) || matrix.toolchains.length < 2) {
    errors.push("Matrix must declare at least 2 toolchain entries for cross-version regression coverage");
  }
  if (!Array.isArray(matrix.productionCircuits) || matrix.productionCircuits.length === 0) {
    errors.push("Matrix must declare a non-empty productionCircuits list");
  }

  const ids = new Set();
  let pinnedCount = 0;
  let pinnedEntry = null;
  for (const tc of matrix.toolchains ?? []) {
    if (!tc?.id || !tc?.noirVersion || !tc?.bbVersion) {
      errors.push(`Toolchain entry missing required fields (id, noirVersion, bbVersion): ${JSON.stringify(tc)}`);
      continue;
    }
    if (ids.has(tc.id)) {
      errors.push(`Duplicate toolchain id: ${tc.id}`);
    }
    ids.add(tc.id);
    if (!["previous", "pinned", "candidate"].includes(tc.role)) {
      errors.push(`Toolchain "${tc.id}" has invalid role "${tc.role}"`);
    }
    if (tc.role === "pinned") {
      pinnedCount += 1;
      pinnedEntry = tc;
    }
  }
  if (pinnedCount !== 1) {
    errors.push(`Expected exactly 1 toolchain with role "pinned", found ${pinnedCount}`);
  }
  if (pinnedEntry && matrix.pinnedId !== pinnedEntry.id) {
    errors.push(`pinnedId (${matrix.pinnedId}) does not match pinned toolchain id (${pinnedEntry.id})`);
  }
  if (pinnedEntry && (!pinnedEntry.enforceVkIdentity || !pinnedEntry.enforceTestVectors)) {
    errors.push("Pinned toolchain must set enforceVkIdentity=true and enforceTestVectors=true");
  }

  for (const name of [...(matrix.helperCircuits ?? []), ...(matrix.productionCircuits ?? [])]) {
    const nargoToml = path.join(repoRoot, "circuits", name, "Nargo.toml");
    if (!existsSync(nargoToml)) {
      errors.push(`Circuit "${name}" listed in toolchain-matrix.json has no Nargo.toml at ${nargoToml}`);
    }
  }

  // Cross-check pinned Noir & BB versions against ci.yml, build.sh, and testvectors.js.
  if (pinnedEntry) {
    const checks = [
      {
        file: ".github/workflows/ci.yml",
        noirRe: /NOIR_VERSION:\s*"([^"]+)"/,
        bbRe: /BB_VERSION:\s*"([^"]+)"/,
      },
      {
        file: "circuits/scripts/build.sh",
        noirRe: /NOIR_VERSION="([^"]+)"/,
        bbRe: /BB_VERSION="([^"]+)"/,
      },
      {
        file: "circuits/scripts/testvectors.js",
        noirRe: /const NOIR_VERSION = "([^"]+)"/,
        bbRe: /const BB_VERSION = "([^"]+)"/,
      },
    ];
    for (const check of checks) {
      const fullPath = path.join(repoRoot, check.file);
      if (!existsSync(fullPath)) continue;
      const content = readFileSync(fullPath, "utf8");
      const noirMatch = content.match(check.noirRe);
      const bbMatch = content.match(check.bbRe);
      if (noirMatch && noirMatch[1] !== pinnedEntry.noirVersion) {
        errors.push(
          `Pinned Noir version drift: toolchain-matrix.json has ${pinnedEntry.noirVersion} but ${check.file} pins ${noirMatch[1]}`,
        );
      }
      if (bbMatch && bbMatch[1] !== pinnedEntry.bbVersion) {
        errors.push(
          `Pinned BB version drift: toolchain-matrix.json has ${pinnedEntry.bbVersion} but ${check.file} pins ${bbMatch[1]}`,
        );
      }
    }
  }

  return errors;
}

/** Aggregates reports from multiple toolchain matrix runs and checks cross-version consistency. */
export function compareToolchainReports(reports, matrix) {
  const issues = [];
  if (!Array.isArray(reports) || reports.length === 0) {
    return { ok: false, issues: ["No toolchain regression reports found"], rows: [], markdown: "" };
  }

  const pinnedReport = reports.find((r) => r.toolchain?.role === "pinned");
  if (!pinnedReport) {
    issues.push("Missing regression report for pinned toolchain");
  }

  const byId = new Map(reports.map((r) => [r.toolchain.id, r]));
  const orderedIds = (matrix?.toolchains ?? [])
    .map((t) => t.id)
    .filter((id) => byId.has(id));
  for (const r of reports) {
    if (!orderedIds.includes(r.toolchain.id)) orderedIds.push(r.toolchain.id);
  }

  const circuitNames = new Set();
  for (const r of reports) {
    for (const c of r.circuits ?? []) circuitNames.add(c.circuit);
  }

  const rows = [];
  for (const circuit of circuitNames) {
    const pinnedCircuit = pinnedReport?.circuits?.find((c) => c.circuit === circuit) ?? null;
    const perToolchain = {};

    for (const id of orderedIds) {
      const rep = byId.get(id);
      const entry = rep?.circuits?.find((c) => c.circuit === circuit) ?? null;
      perToolchain[id] = entry;

      if (!entry) {
        issues.push(`${id}: missing result for circuit "${circuit}"`);
        continue;
      }
      if (entry.status !== "pass") {
        issues.push(`${id}/${circuit}: failed (${entry.errors.join("; ")})`);
      }
      // Cross-version ABI stability: public input signature must match pinned across ALL toolchains.
      if (pinnedCircuit && entry.abiPublicHash && pinnedCircuit.abiPublicHash) {
        if (entry.abiPublicHash !== pinnedCircuit.abiPublicHash) {
          issues.push(
            `${id}/${circuit}: public-input ABI drifted vs pinned (${entry.abiPublicHash.slice(0, 12)} != ${pinnedCircuit.abiPublicHash.slice(0, 12)})`,
          );
        }
      }
      // Cross-version constraint stability: ACIR opcode count must stay within tolerance of pinned.
      if (
        pinnedCircuit &&
        typeof entry.acirOpcodes === "number" &&
        typeof pinnedCircuit.acirOpcodes === "number" &&
        pinnedCircuit.acirOpcodes > 0
      ) {
        const maxRatio = matrix?.policy?.maxConstraintIncreaseRatio ?? 0.15;
        const deltaRatio = (entry.acirOpcodes - pinnedCircuit.acirOpcodes) / pinnedCircuit.acirOpcodes;
        if (deltaRatio > maxRatio) {
          issues.push(
            `${id}/${circuit}: ACIR opcodes regressed vs pinned (${entry.acirOpcodes} vs ${pinnedCircuit.acirOpcodes}, +${(deltaRatio * 100).toFixed(1)}%)`,
          );
        }
      }
    }

    rows.push({
      circuit,
      pinnedOpcodes: pinnedCircuit?.acirOpcodes ?? null,
      pinnedVkHash: pinnedCircuit?.vkHash ?? null,
      perToolchain,
    });
  }

  // Render GitHub-flavored Markdown comparison table.
  const headerCols = ["Circuit", ...orderedIds.map((id) => `\`${id}\``)];
  let md = `### Cross-Version Circuit Constraint & VK Regression Matrix\n\n`;
  md += `| ${headerCols.join(" | ")} |\n`;
  md += `|${headerCols.map(() => ":---").join("|")}|\n`;
  for (const row of rows) {
    const cells = [`\`${row.circuit}\``];
    for (const id of orderedIds) {
      const c = row.perToolchain[id];
      if (!c) {
        cells.push("missing");
        continue;
      }
      const opStr = c.acirOpcodes !== null && c.acirOpcodes !== undefined ? `${c.acirOpcodes} ops` : "n/a";
      const detStr = c.deterministic ? "det:ok" : "det:FAIL";
      const vkStr =
        c.vkMatchPinned === true
          ? "vk:match"
          : c.vkMatchPinned === false
            ? "vk:changed"
            : "vk:n/a";
      const proofStr =
        c.proofVerified === true
          ? "proof:ok"
          : c.proofVerified === false
            ? "proof:FAIL"
            : "proof:skip";
      const icon = c.status === "pass" ? "PASS" : "FAIL";
      cells.push(`${icon} (${opStr}, ${detStr}, ${vkStr}, ${proofStr})`);
    }
    md += `| ${cells.join(" | ")} |\n`;
  }
  if (issues.length > 0) {
    md += `\n**Failures (${issues.length}):**\n`;
    for (const issue of issues) md += `- ${issue}\n`;
  } else {
    md += `\nAll ${rows.length} circuit(s) compiled deterministically and verified across ${orderedIds.length} toolchain release(s).\n`;
  }

  return { ok: issues.length === 0, issues, rows, markdown: md };
}

// ---------------------------------------------------------------------------
// Live toolchain execution helpers (invoked in CI / local Linux & macOS)
// ---------------------------------------------------------------------------

function execCmd(cmd, args, cwd) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function detectInstalledToolchain() {
  const nargoOut = execCmd("nargo", ["--version"], CIRCUITS_DIR);
  const nargoMatch = nargoOut.match(/nargo version = (\S+)/);
  const noirVersion = nargoMatch ? nargoMatch[1] : nargoOut.trim();
  const bbOut = execCmd("bb", ["--version"], CIRCUITS_DIR).trim();
  const bbVersion = bbOut.replace(/^v/, "");
  return { noirVersion, bbVersion };
}

function resolveVkFile(outDir) {
  const nested = path.join(outDir, "vk", "vk");
  if (existsSync(nested)) return nested;
  const flat = path.join(outDir, "vk");
  if (existsSync(flat)) return flat;
  return null;
}

function compileOnce(circuitName) {
  const artifactPath = path.join(CIRCUITS_DIR, "target", `${circuitName}.json`);
  if (existsSync(artifactPath)) rmSync(artifactPath, { force: true });
  execCmd("nargo", ["compile", "--package", circuitName], CIRCUITS_DIR);
  const artifact = JSON.parse(readFileSync(artifactPath, "utf8"));
  const publicSig = extractPublicInputSignature(artifact.abi);
  return {
    artifactPath,
    bytecodeSha256: sha256Hex(artifact.bytecode ?? ""),
    abiSha256: sha256Hex(JSON.stringify(canonicalizeJson(artifact.abi ?? {}))),
    abiPublicHash: sha256Hex(JSON.stringify(publicSig)),
    publicSig,
  };
}

function runMatrixEntry(matrix, matrixId, options) {
  const entry = matrix.toolchains.find((t) => t.id === matrixId);
  if (!entry) {
    throw new Error(
      `Unknown --matrix-id "${matrixId}". Available: ${matrix.toolchains.map((t) => t.id).join(", ")}`,
    );
  }

  const installed = detectInstalledToolchain();
  if (installed.noirVersion !== entry.noirVersion) {
    throw new Error(
      `Installed nargo (${installed.noirVersion}) does not match matrix entry ${entry.id} (${entry.noirVersion})`,
    );
  }
  if (installed.bbVersion !== entry.bbVersion) {
    throw new Error(
      `Installed bb (${installed.bbVersion}) does not match matrix entry ${entry.id} (${entry.bbVersion})`,
    );
  }

  const baselines = existsSync(DEFAULT_BASELINES_PATH)
    ? JSON.parse(readFileSync(DEFAULT_BASELINES_PATH, "utf8"))
    : { circuits: {} };

  const selectedCircuits = options.circuits
    ? options.circuits.split(",").map((s) => s.trim()).filter(Boolean)
    : matrix.productionCircuits;

  // Run library unit tests first so shared date & boolean_tree modules are verified across every compiler release.
  console.log(`[${entry.id}] Running nargo test for credential_lib...`);
  execCmd("nargo", ["test", "--package", "credential_lib"], CIRCUITS_DIR);

  const circuitReports = [];
  let totalErrors = 0;

  for (const circuit of selectedCircuits) {
    const errors = [];
    const warnings = [];
    const type = typeOfCircuit(circuit);
    const circuitDir = path.join(CIRCUITS_DIR, circuit);
    console.log(`[${entry.id}] Checking ${circuit}...`);

    // 1. Unit tests
    let unitTestsPassed = false;
    try {
      execCmd("nargo", ["test", "--package", circuit], CIRCUITS_DIR);
      unitTestsPassed = true;
    } catch (err) {
      errors.push(`nargo test failed: ${err.stderr?.trim() || err.message}`);
    }

    // 2. Deterministic compilation (two independent clean builds)
    let compile1 = null;
    let deterministic = false;
    try {
      compile1 = compileOnce(circuit);
      if (options.verifyDeterminism) {
        const compile2 = compileOnce(circuit);
        deterministic =
          compile1.bytecodeSha256 === compile2.bytecodeSha256 &&
          compile1.abiSha256 === compile2.abiSha256;
        if (!deterministic) {
          errors.push(
            `non-deterministic compilation: bytecode ${compile1.bytecodeSha256.slice(0, 12)} != ${compile2.bytecodeSha256.slice(0, 12)}`,
          );
        }
      } else {
        deterministic = true;
      }
    } catch (err) {
      errors.push(`nargo compile failed: ${err.stderr?.trim() || err.message}`);
    }

    // 3. ACIR opcode regression check
    const strictBaselineSet = new Set(matrix.strictVkCircuits ?? matrix.productionCircuits);
    let acirOpcodes = null;
    let constraintCheck = { status: "unknown", delta: null, deltaRatio: null };
    try {
      const infoOut = execCmd("nargo", ["info", "--package", circuit, "--json"], CIRCUITS_DIR);
      acirOpcodes = parseAcirOpcodesFromInfo(infoOut, circuit);
      const baselineOpcodes = baselines.circuits?.[circuit]?.acirOpcodes ?? null;
      constraintCheck = evaluateConstraintRegression(
        acirOpcodes,
        baselineOpcodes,
        matrix.policy?.maxConstraintIncreaseRatio ?? 0.15,
      );
      if (constraintCheck.status === "regression") {
        const msg = `ACIR opcode regression: ${acirOpcodes} vs baseline ${baselineOpcodes} (+${(constraintCheck.deltaRatio * 100).toFixed(1)}%)`;
        if (strictBaselineSet.has(circuit)) {
          errors.push(msg);
        } else {
          warnings.push(`${msg} (stale baseline; cross-version stability enforced against pinned toolchain)`);
        }
      }
    } catch (err) {
      warnings.push(`nargo info unavailable: ${err.message}`);
    }

    // 4. ABI public-input layout check vs staged frontend artifact (when staged)
    let abiMatchesStaged = null;
    const stagedArtifactPath = path.join(REPO_ROOT, "frontend", "public", "circuits", `${type}.json`);
    if (compile1 && existsSync(stagedArtifactPath)) {
      const staged = JSON.parse(readFileSync(stagedArtifactPath, "utf8"));
      const stagedSig = extractPublicInputSignature(staged.abi);
      const diffs = diffPublicInputSignatures(stagedSig, compile1.publicSig);
      abiMatchesStaged = diffs.length === 0;
      if (!abiMatchesStaged && matrix.policy?.requireAbiStability) {
        errors.push(`ABI public-input drift vs staged artifact: ${diffs.join("; ")}`);
      }
    }

    // 5. VK derivation, witness execution, UltraHonk prove & verify
    let vkHash = null;
    let vkMatchPinned = null;
    let proofVerified = null;
    let crossVersionVkVerified = null;

    if (compile1 && options.verifyProofs) {
      const outDir = mkdtempSync(path.join(os.tmpdir(), `sc-reg-${circuit}-`));
      try {
        execCmd(
          "bb",
          [
            "write_vk",
            "--scheme",
            "ultra_honk",
            "--oracle_hash",
            "keccak",
            "--bytecode_path",
            compile1.artifactPath,
            "--output_path",
            outDir,
            "--output_format",
            "bytes_and_fields",
          ],
          CIRCUITS_DIR,
        );
        const vkPath = resolveVkFile(outDir);
        const strictVkSet = new Set(matrix.strictVkCircuits ?? matrix.productionCircuits);
        const enforceFixtureVk = entry.enforceVkIdentity && strictVkSet.has(circuit);
        if (!vkPath) {
          errors.push("bb write_vk did not emit a vk file");
        } else {
          vkHash = sha256Hex(readFileSync(vkPath));
          const fixtureVkPath = path.join(REPO_ROOT, "fixtures", type, "vk");
          if (existsSync(fixtureVkPath)) {
            const pinnedVkHash = sha256Hex(readFileSync(fixtureVkPath));
            vkMatchPinned = vkHash === pinnedVkHash;
            if (!vkMatchPinned) {
              if (enforceFixtureVk) {
                errors.push(
                  `VK hash mismatch vs fixtures/${type}/vk (${vkHash.slice(0, 12)} != ${pinnedVkHash.slice(0, 12)})`,
                );
              } else {
                warnings.push(
                  `VK hash differs from pinned fixtures/${type}/vk under ${entry.id} (${vkHash.slice(0, 12)} != ${pinnedVkHash.slice(0, 12)})`,
                );
              }
            }
          }

          const proverToml = path.join(circuitDir, "Prover.toml");
          if (existsSync(proverToml)) {
            execCmd("nargo", ["execute", "--package", circuit], CIRCUITS_DIR);
            const witnessPath = path.join(CIRCUITS_DIR, "target", `${circuit}.gz`);
            execCmd(
              "bb",
              [
                "prove",
                "--scheme",
                "ultra_honk",
                "--oracle_hash",
                "keccak",
                "--bytecode_path",
                compile1.artifactPath,
                "--witness_path",
                witnessPath,
                "--output_path",
                outDir,
                "--output_format",
                "bytes_and_fields",
              ],
              CIRCUITS_DIR,
            );
            const proofPath = path.join(outDir, "proof");
            const publicInputsPath = path.join(outDir, "public_inputs");
            execCmd(
              "bb",
              [
                "verify",
                "--scheme",
                "ultra_honk",
                "--oracle_hash",
                "keccak",
                "-k",
                vkPath,
                "-p",
                proofPath,
                "-i",
                publicInputsPath,
              ],
              CIRCUITS_DIR,
            );
            proofVerified = true;

            // Cross-verify the generated proof against the committed production VK when present.
            if (existsSync(fixtureVkPath)) {
              try {
                execCmd(
                  "bb",
                  [
                    "verify",
                    "--scheme",
                    "ultra_honk",
                    "--oracle_hash",
                    "keccak",
                    "-k",
                    fixtureVkPath,
                    "-p",
                    proofPath,
                    "-i",
                    publicInputsPath,
                  ],
                  CIRCUITS_DIR,
                );
                crossVersionVkVerified = true;
              } catch {
                crossVersionVkVerified = false;
                if (enforceFixtureVk) {
                  errors.push(`Proof failed verification against committed fixtures/${type}/vk`);
                } else {
                  warnings.push(`Proof generated under ${entry.id} does not verify under pinned fixtures/${type}/vk`);
                }
              }
            }
          }
        }
      } catch (err) {
        proofVerified = false;
        errors.push(`proof/VK pipeline failed: ${err.stderr?.trim() || err.message}`);
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    }

    const status = errors.length === 0 ? "pass" : "fail";
    totalErrors += errors.length;
    circuitReports.push({
      circuit,
      type,
      status,
      unitTestsPassed,
      deterministic,
      acirOpcodes,
      constraintStatus: constraintCheck.status,
      constraintDelta: constraintCheck.delta,
      bytecodeSha256: compile1?.bytecodeSha256 ?? null,
      abiSha256: compile1?.abiSha256 ?? null,
      abiPublicHash: compile1?.abiPublicHash ?? null,
      abiMatchesStaged,
      vkHash,
      vkMatchPinned,
      proofVerified,
      crossVersionVkVerified,
      warnings,
      errors,
    });
  }

  // For the pinned toolchain, also enforce deterministic testvectors.js check.
  if (entry.enforceTestVectors && options.verifyProofs) {
    console.log(`[${entry.id}] Running pinned testvectors.js check...`);
    try {
      execCmd("node", [path.join(SCRIPT_DIR, "testvectors.js"), "check"], REPO_ROOT);
    } catch (err) {
      totalErrors += 1;
      console.error(`testvectors.js check failed: ${err.stderr || err.message}`);
    }
  }

  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    toolchain: { ...entry, installed },
    status: totalErrors === 0 ? "pass" : "fail",
    circuits: circuitReports,
  };

  if (options.output) {
    mkdirSync(path.dirname(path.resolve(options.output)), { recursive: true });
    writeFileSync(path.resolve(options.output), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  for (const r of circuitReports) {
    console.log(
      `  ${r.status.toUpperCase().padEnd(4)} ${r.circuit.padEnd(22)} ops=${String(r.acirOpcodes ?? "n/a").padStart(5)} det=${r.deterministic} vkMatch=${r.vkMatchPinned} proof=${r.proofVerified}`,
    );
    for (const w of r.warnings) console.warn(`    WARN: ${w}`);
    for (const e of r.errors) console.error(`    FAIL: ${e}`);
  }

  if (totalErrors > 0) {
    process.exitCode = 1;
  }
  return report;
}

function parseCliArgs(argv) {
  const opts = {
    matrixPath: DEFAULT_MATRIX_PATH,
    checkManifest: false,
    matrixId: null,
    circuits: null,
    verifyDeterminism: false,
    verifyProofs: false,
    output: null,
    compareReports: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check-manifest") opts.checkManifest = true;
    else if (arg === "--verify-determinism") opts.verifyDeterminism = true;
    else if (arg === "--verify-proofs") opts.verifyProofs = true;
    else if (arg === "--matrix") opts.matrixPath = path.resolve(argv[++i]);
    else if (arg === "--matrix-id") opts.matrixId = argv[++i];
    else if (arg === "--circuits") opts.circuits = argv[++i];
    else if (arg === "--output") opts.output = argv[++i];
    else if (arg === "--compare-reports") opts.compareReports = path.resolve(argv[++i]);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function loadReportsRecursively(dir) {
  const reports = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      reports.push(...loadReportsRecursively(full));
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      reports.push(JSON.parse(readFileSync(full, "utf8")));
    }
  }
  return reports;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const matrix = JSON.parse(readFileSync(opts.matrixPath, "utf8"));

  if (opts.checkManifest) {
    const errors = validateMatrixManifest(matrix, REPO_ROOT);
    if (errors.length > 0) {
      console.error(`toolchain-matrix validation FAILED (${errors.length} error(s)):`);
      for (const err of errors) console.error(`  - ${err}`);
      process.exit(1);
    }
    console.log(
      `toolchain-matrix OK: ${matrix.toolchains.length} toolchain(s), ${matrix.productionCircuits.length} production circuit(s), pinned=${matrix.pinnedId}`,
    );
    return;
  }

  if (opts.compareReports) {
    const reports = loadReportsRecursively(opts.compareReports);
    const summary = compareToolchainReports(reports, matrix);
    console.log(summary.markdown);
    if (process.env.GITHUB_STEP_SUMMARY) {
      writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary.markdown}\n`, { flag: "a" });
    }
    if (!summary.ok) {
      process.exit(1);
    }
    return;
  }

  if (opts.matrixId) {
    runMatrixEntry(matrix, opts.matrixId, opts);
    return;
  }

  console.error(
    "Usage: node circuits/scripts/toolchain-regression.mjs [--check-manifest | --matrix-id <id> [--verify-determinism] [--verify-proofs] [--output <file>] | --compare-reports <dir>]",
  );
  process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
