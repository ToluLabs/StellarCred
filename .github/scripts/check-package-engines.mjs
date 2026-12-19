import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ignored = new Set([".git", "node_modules", ".next", "dist", "coverage"]);

async function packageFiles(root, relative = "") {
  const entries = await readdir(path.join(root, relative), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const child = path.join(relative, entry.name);
    if (entry.isDirectory() && !ignored.has(entry.name)) files.push(...await packageFiles(root, child));
    else if (entry.isFile() && entry.name === "package.json") files.push(child);
  }
  return files;
}

export async function checkPackageEngines(root) {
  const declarations = [];
  for (const file of (await packageFiles(root)).sort()) {
    let manifest;
    try { manifest = JSON.parse(await readFile(path.join(root, file), "utf8")); }
    catch (error) { throw new Error("Unable to read " + file + ": " + error.message); }
    const range = manifest.engines?.node;
    if (typeof range === "string" && range.trim()) declarations.push({ file, range: range.trim() });
  }
  const ranges = [...new Set(declarations.map((item) => item.range))];
  if (ranges.length > 1) {
    return { ok: false, message: "Inconsistent engines.node declarations found:\n" + declarations.map((item) => "  " + item.file + ": " + item.range).join("\n") };
  }
  return { ok: true, message: declarations.length ? "All " + declarations.length + " engines.node declarations are consistent (" + ranges[0] + ")." : "No engines.node declarations found; nothing to compare." };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await checkPackageEngines(process.cwd());
  console.log(result.message);
  if (!result.ok) process.exitCode = 1;
}
