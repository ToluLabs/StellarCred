import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ignoredDirectories = new Set([".git", "node_modules", ".next", "dist", "coverage"]);

async function findPackageManifests(root, relative = "") {
  const entries = await readdir(path.join(root, relative), { withFileTypes: true });
  const manifests = [];

  for (const entry of entries) {
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      if (!ignoredDirectories.has(entry.name)) {
        manifests.push(...await findPackageManifests(root, child));
      }
    } else if (entry.isFile() && entry.name === "package.json") {
      manifests.push(child);
    }
  }

  return manifests;
}

/**
 * Checks that every declared engines.node range in the workspace is identical.
 * Packages that omit engines.node are allowed; malformed declarations are not.
 */
export async function checkPackageEngines(root) {
  const declarations = [];
  const errors = [];
  const manifests = (await findPackageManifests(root)).sort();

  for (const file of manifests) {
    let manifest;
    try {
      manifest = JSON.parse(await readFile(path.join(root, file), "utf8"));
    } catch (error) {
      errors.push(`${file}: invalid package.json (${error.message})`);
      continue;
    }

    const nodeRange = manifest.engines?.node;
    if (nodeRange === undefined) continue;
    if (typeof nodeRange !== "string" || nodeRange.trim().length === 0) {
      errors.push(`${file}: engines.node must be a non-empty string`);
      continue;
    }
    declarations.push({ file, range: nodeRange.trim() });
  }

  if (errors.length > 0) {
    return { ok: false, message: `Invalid package engine declarations:\n${errors.join("\n")}` };
  }

  const ranges = [...new Set(declarations.map(({ range }) => range))];
  if (ranges.length > 1) {
    return {
      ok: false,
      message: [
        "Inconsistent engines.node declarations found:",
        ...declarations.map(({ file, range }) => `  ${file}: ${range}`),
      ].join("\n"),
    };
  }

  if (declarations.length === 0) {
    return { ok: true, message: "No engines.node declarations found; nothing to compare." };
  }

  return {
    ok: true,
    message: `All ${declarations.length} engines.node declarations are consistent (${ranges[0]}).`,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await checkPackageEngines(process.cwd());
  console.log(result.message);
  if (!result.ok) process.exitCode = 1;
}
