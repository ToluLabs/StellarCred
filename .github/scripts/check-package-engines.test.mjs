import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkPackageEngines } from "./check-package-engines.mjs";

async function withWorkspace(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "stellarcred-engines-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeManifest(root, relativePath, value) {
  const target = path.join(root, relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(value));
}

test("accepts matching Node.js engine declarations across nested packages", async () => {
  await withWorkspace(async (root) => {
    await writeManifest(root, "package.json", { engines: { node: ">=18.17" } });
    await writeManifest(root, "frontend/package.json", { engines: { node: ">=18.17" } });
    const result = await checkPackageEngines(root);
    assert.equal(result.ok, true);
    assert.match(result.message, /2 engines\.node declarations are consistent/);
  });
});

test("reports every package path when engine declarations differ", async () => {
  await withWorkspace(async (root) => {
    await writeManifest(root, "package.json", { engines: { node: ">=18" } });
    await writeManifest(root, "frontend/package.json", { engines: { node: ">=18.17" } });
    const result = await checkPackageEngines(root);
    assert.equal(result.ok, false);
    assert.match(result.message, /package\.json: >=18/);
    assert.match(result.message, /frontend\/package\.json: >=18\.17/);
  });
});

test("allows packages that do not declare engines.node", async () => {
  await withWorkspace(async (root) => {
    await writeManifest(root, "package.json", { engines: { node: ">=18.17" } });
    await writeManifest(root, "examples/package.json", { name: "example" });
    const result = await checkPackageEngines(root);
    assert.equal(result.ok, true);
  });
});

test("reports malformed engines.node declarations with their package path", async () => {
  await withWorkspace(async (root) => {
    await writeManifest(root, "frontend/package.json", { engines: { node: 18 } });
    const result = await checkPackageEngines(root);
    assert.equal(result.ok, false);
    assert.match(result.message, /frontend\/package\.json: engines\.node must be a non-empty string/);
  });
});
