import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkPackageEngines } from "./check-package-engines.mjs";

async function workspace(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "stellarcred-engines-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}
async function manifest(root, file, value) {
  const target = path.join(root, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(value));
}
test("accepts matching Node.js engine declarations", async () => workspace(async (root) => {
  await manifest(root, "package.json", { engines: { node: ">=18.17" } });
  await manifest(root, "frontend/package.json", { engines: { node: ">=18.17" } });
  const result = await checkPackageEngines(root);
  assert.equal(result.ok, true);
  assert.match(result.message, /2 engines\.node declarations are consistent/);
}));
test("reports all mismatched package paths", async () => workspace(async (root) => {
  await manifest(root, "package.json", { engines: { node: ">=18" } });
  await manifest(root, "frontend/package.json", { engines: { node: ">=18.17" } });
  const result = await checkPackageEngines(root);
  assert.equal(result.ok, false);
  assert.match(result.message, /package\.json: >=18/);
  assert.match(result.message, /frontend\/package\.json: >=18\.17/);
}));
test("ignores packages without an engines.node declaration", async () => workspace(async (root) => {
  await manifest(root, "package.json", { engines: { node: ">=18.17" } });
  await manifest(root, "examples/package.json", { name: "example" });
  const result = await checkPackageEngines(root);
  assert.equal(result.ok, true);
}));
