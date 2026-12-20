#!/usr/bin/env node
/**
 * bundle-size-diff.mjs — Measure Next.js bundle output (paired with
 * @next/bundle-analyzer) and render a visual Markdown PR diff report (#1100).
 *
 * Subcommands:
 *   node scripts/bundle-size-diff.mjs measure [--next-dir .next] [--out bundle-stats.json]
 *   node scripts/bundle-size-diff.mjs compare --base base.json --head head.json [--markdown diff.md] [--warn-kb 10] [--fail-kb 50]
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

export const PR_COMMENT_MARKER = "<!-- stellarcred-bundle-size-diff -->";

/**
 * Computes raw and gzipped byte sizes for a file on disk.
 * Returns `{ raw: 0, gzip: 0 }` if the file does not exist.
 */
export function measureFileBytes(filePath) {
  if (!fs.existsSync(filePath)) {
    return { raw: 0, gzip: 0 };
  }
  const buf = fs.readFileSync(filePath);
  const gz = zlib.gzipSync(buf, { level: 9 });
  return { raw: buf.byteLength, gzip: gz.byteLength };
}

/**
 * Recursively collects all file paths under `dir`, normalized to POSIX
 * relative paths from `baseDir`.
 */
function walkFiles(dir, baseDir) {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, baseDir));
    } else if (entry.isFile()) {
      results.push(path.relative(baseDir, full).split(path.sep).join("/"));
    }
  }
  return results;
}

/**
 * Normalizes a Next.js hashed chunk filename into a stable logical chunk key
 * so base vs PR diffs match across content-hash changes.
 * e.g. `static/chunks/app/holder/page-a1b2c3d4e5f6.js` -> `static/chunks/app/holder/page.js`
 */
export function normalizeChunkKey(relPath) {
  return relPath.replace(/-[0-9a-f]{8,20}(\.(?:js|css))$/i, "$1");
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Measures a Next.js `.next` build directory and produces a deterministic
 * JSON-serializable snapshot of route bundles, asset categories, and chunks.
 */
export function measureNextBuild(nextDir) {
  const resolvedNext = path.resolve(nextDir);
  if (!fs.existsSync(resolvedNext)) {
    throw new Error(`Next.js build directory not found: ${resolvedNext}`);
  }

  const staticDir = path.join(resolvedNext, "static");
  const allStaticFiles = walkFiles(staticDir, resolvedNext);

  const fileSizes = new Map();
  for (const rel of allStaticFiles) {
    if (!rel.endsWith(".js") && !rel.endsWith(".css")) continue;
    fileSizes.set(rel, measureFileBytes(path.join(resolvedNext, rel)));
  }

  // Categorize client assets
  const assets = {
    totalJs: { raw: 0, gzip: 0, count: 0 },
    totalCss: { raw: 0, gzip: 0, count: 0 },
    vendorChunks: { raw: 0, gzip: 0, count: 0 },
    appChunks: { raw: 0, gzip: 0, count: 0 },
    sharedChunks: { raw: 0, gzip: 0, count: 0 },
  };

  const chunks = {};
  for (const [rel, sz] of fileSizes.entries()) {
    const key = normalizeChunkKey(rel);
    const prev = chunks[key] ?? { raw: 0, gzip: 0 };
    chunks[key] = { raw: prev.raw + sz.raw, gzip: prev.gzip + sz.gzip };

    if (rel.endsWith(".css")) {
      assets.totalCss.raw += sz.raw;
      assets.totalCss.gzip += sz.gzip;
      assets.totalCss.count += 1;
      continue;
    }

    assets.totalJs.raw += sz.raw;
    assets.totalJs.gzip += sz.gzip;
    assets.totalJs.count += 1;

    if (rel.includes("vendor")) {
      assets.vendorChunks.raw += sz.raw;
      assets.vendorChunks.gzip += sz.gzip;
      assets.vendorChunks.count += 1;
    } else if (rel.startsWith("static/chunks/app/")) {
      assets.appChunks.raw += sz.raw;
      assets.appChunks.gzip += sz.gzip;
      assets.appChunks.count += 1;
    } else {
      assets.sharedChunks.raw += sz.raw;
      assets.sharedChunks.gzip += sz.gzip;
      assets.sharedChunks.count += 1;
    }
  }

  // Extract per-route bundles from Next.js manifests
  /** @type {Record<string, { raw: number, gzip: number, files: number }>} */
  const routes = {};
  const appManifest = readJsonIfExists(path.join(resolvedNext, "app-build-manifest.json"));
  const pagesManifest = readJsonIfExists(path.join(resolvedNext, "build-manifest.json"));

  const addRouteFiles = (routeName, files) => {
    const unique = new Set(
      (files ?? []).filter((f) => typeof f === "string" && (f.endsWith(".js") || f.endsWith(".css"))),
    );
    let raw = 0;
    let gzip = 0;
    for (const rel of unique) {
      const normalized = rel.startsWith("static/") ? rel : `static/${rel.replace(/^\/+/, "")}`;
      const sz = fileSizes.get(normalized) ?? measureFileBytes(path.join(resolvedNext, normalized));
      raw += sz.raw;
      gzip += sz.gzip;
    }
    routes[routeName] = { raw, gzip, files: unique.size };
  };

  if (appManifest?.pages && typeof appManifest.pages === "object") {
    for (const [route, files] of Object.entries(appManifest.pages)) {
      // Skip internal Next.js error/not-found routes unless explicitly desired
      if (route.startsWith("/_")) continue;
      const cleanRoute = route.replace(/\/page$/, "") || "/";
      addRouteFiles(cleanRoute, files);
    }
  }

  if (Object.keys(routes).length === 0 && pagesManifest?.pages) {
    for (const [route, files] of Object.entries(pagesManifest.pages)) {
      if (route.startsWith("/_")) continue;
      addRouteFiles(route, files);
    }
  }

  // Detect @next/bundle-analyzer HTML reports
  const analyzeDir = path.join(resolvedNext, "analyze");
  const analyzerReports = fs.existsSync(analyzeDir)
    ? fs
        .readdirSync(analyzeDir)
        .filter((f) => f.endsWith(".html"))
        .sort()
    : [];

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    routes,
    assets,
    chunks,
    analyzerReports,
  };
}

/**
 * Formats byte count into human-readable string (e.g. `14.2 kB`, `+2.4 kB`).
 */
export function formatBytes(bytes, { signed = false } = {}) {
  const abs = Math.abs(bytes);
  const prefix = signed ? (bytes > 0 ? "+" : bytes < 0 ? "-" : "") : bytes < 0 ? "-" : "";
  if (abs < 1024) {
    return `${prefix}${abs} B`;
  }
  if (abs < 1024 * 1024) {
    return `${prefix}${(abs / 1024).toFixed(2)} kB`;
  }
  return `${prefix}${(abs / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Formats percentage delta (e.g. `+4.2%`, `-1.8%`, `0.0%`, `new`).
 */
export function formatPercent(baseBytes, headBytes) {
  if (baseBytes === 0 && headBytes === 0) return "0.0%";
  if (baseBytes === 0) return "new";
  if (headBytes === 0) return "removed";
  const pct = ((headBytes - baseBytes) / baseBytes) * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

/**
 * Renders a compact visual bar showing relative magnitude of a gzip delta.
 */
export function renderDeltaBar(deltaBytes, scaleBytes = 25 * 1024) {
  if (deltaBytes === 0) return "·";
  const units = Math.min(8, Math.max(1, Math.round((Math.abs(deltaBytes) / scaleBytes) * 8)));
  return deltaBytes > 0 ? "🟥".repeat(units) : "🟩".repeat(units);
}

/**
 * Compares two snapshots produced by {@link measureNextBuild}.
 */
export function compareBundleStats(base, head, options = {}) {
  const warnBytes = (options.warnKb ?? 10) * 1024;
  const failBytes = (options.failKb ?? 50) * 1024;

  const allRoutes = Array.from(
    new Set([...Object.keys(base.routes ?? {}), ...Object.keys(head.routes ?? {})]),
  ).sort();

  const routeDiffs = allRoutes.map((route) => {
    const baseEntry = base.routes?.[route] ?? { raw: 0, gzip: 0, files: 0 };
    const headEntry = head.routes?.[route] ?? { raw: 0, gzip: 0, files: 0 };
    const deltaGzip = headEntry.gzip - baseEntry.gzip;
    const deltaRaw = headEntry.raw - baseEntry.raw;
    return {
      route,
      baseGzip: baseEntry.gzip,
      headGzip: headEntry.gzip,
      deltaGzip,
      deltaRaw,
      percent: formatPercent(baseEntry.gzip, headEntry.gzip),
      status:
        deltaGzip >= failBytes
          ? "fail"
          : deltaGzip >= warnBytes
            ? "warn"
            : deltaGzip < 0
              ? "improved"
              : "ok",
    };
  });

  const assetKeys = ["totalJs", "sharedChunks", "vendorChunks", "appChunks", "totalCss"];
  const assetDiffs = assetKeys.map((key) => {
    const baseEntry = base.assets?.[key] ?? { raw: 0, gzip: 0, count: 0 };
    const headEntry = head.assets?.[key] ?? { raw: 0, gzip: 0, count: 0 };
    return {
      key,
      baseGzip: baseEntry.gzip,
      headGzip: headEntry.gzip,
      deltaGzip: headEntry.gzip - baseEntry.gzip,
      percent: formatPercent(baseEntry.gzip, headEntry.gzip),
    };
  });

  const allChunks = Array.from(
    new Set([...Object.keys(base.chunks ?? {}), ...Object.keys(head.chunks ?? {})]),
  );

  const chunkDiffs = allChunks
    .map((chunk) => {
      const b = base.chunks?.[chunk]?.gzip ?? 0;
      const h = head.chunks?.[chunk]?.gzip ?? 0;
      return {
        chunk,
        baseGzip: b,
        headGzip: h,
        deltaGzip: h - b,
        percent: formatPercent(b, h),
      };
    })
    .filter((c) => c.deltaGzip !== 0)
    .sort((a, b) => Math.abs(b.deltaGzip) - Math.abs(a.deltaGzip));

  const totalJsDiff = assetDiffs.find((a) => a.key === "totalJs") ?? {
    baseGzip: 0,
    headGzip: 0,
    deltaGzip: 0,
    percent: "0.0%",
  };

  const hasFailure =
    totalJsDiff.deltaGzip >= failBytes || routeDiffs.some((r) => r.status === "fail");
  const hasWarning =
    totalJsDiff.deltaGzip >= warnBytes || routeDiffs.some((r) => r.status === "warn");

  return {
    warnBytes,
    failBytes,
    totalJsDiff,
    routeDiffs,
    assetDiffs,
    topChunkDiffs: chunkDiffs.slice(0, 15),
    analyzerReports: head.analyzerReports ?? [],
    hasWarning,
    hasFailure,
  };
}

const ASSET_LABELS = {
  totalJs: "Total Client JS",
  sharedChunks: "Shared JS Chunks",
  vendorChunks: "Vendor Chunks",
  appChunks: "App Route Chunks",
  totalCss: "Total CSS",
};

function statusIcon(status) {
  switch (status) {
    case "fail":
      return "🔴";
    case "warn":
      return "🟡";
    case "improved":
      return "🟢";
    default:
      return "⚪";
  }
}

/**
 * Renders a Markdown pull-request comment from a {@link compareBundleStats} result.
 */
export function renderMarkdownReport(comparison, options = {}) {
  const headlineIcon = comparison.hasFailure
    ? "🔴"
    : comparison.hasWarning
      ? "🟡"
      : comparison.totalJsDiff.deltaGzip < 0
        ? "🟢"
        : "✅";

  const lines = [
    PR_COMMENT_MARKER,
    `## ${headlineIcon} Next.js Bundle Size Diff`,
    "",
    `**Total Client JS (gzip):** \`${formatBytes(comparison.totalJsDiff.baseGzip)}\` → \`${formatBytes(comparison.totalJsDiff.headGzip)}\` (**${formatBytes(comparison.totalJsDiff.deltaGzip, { signed: true })}**, ${comparison.totalJsDiff.percent})`,
    "",
    "### Asset Summary (gzip)",
    "",
    "| Asset Group | Base | PR | Delta | Change | Visual |",
    "| :--- | ---: | ---: | ---: | ---: | :--- |",
  ];

  for (const a of comparison.assetDiffs) {
    lines.push(
      `| ${ASSET_LABELS[a.key] ?? a.key} | ${formatBytes(a.baseGzip)} | ${formatBytes(a.headGzip)} | ${formatBytes(a.deltaGzip, { signed: true })} | ${a.percent} | ${renderDeltaBar(a.deltaGzip)} |`,
    );
  }

  lines.push(
    "",
    "### Page & Route Bundle Diff (gzip)",
    "",
    "| Status | Route | Base | PR | Delta | Change | Visual |",
    "| :---: | :--- | ---: | ---: | ---: | ---: | :--- |",
  );

  if (comparison.routeDiffs.length === 0) {
    lines.push("| ⚪ | _(no routes measured)_ | 0 B | 0 B | 0 B | 0.0% | · |");
  } else {
    for (const r of comparison.routeDiffs) {
      lines.push(
        `| ${statusIcon(r.status)} | \`${r.route}\` | ${formatBytes(r.baseGzip)} | ${formatBytes(r.headGzip)} | ${formatBytes(r.deltaGzip, { signed: true })} | ${r.percent} | ${renderDeltaBar(r.deltaGzip)} |`,
      );
    }
  }

  if (comparison.topChunkDiffs.length > 0) {
    lines.push(
      "",
      "<details>",
      `<summary>Top ${comparison.topChunkDiffs.length} changed chunks</summary>`,
      "",
      "| Chunk | Base | PR | Delta | Change |",
      "| :--- | ---: | ---: | ---: | ---: |",
    );
    for (const c of comparison.topChunkDiffs) {
      lines.push(
        `| \`${c.chunk}\` | ${formatBytes(c.baseGzip)} | ${formatBytes(c.headGzip)} | ${formatBytes(c.deltaGzip, { signed: true })} | ${c.percent} |`,
      );
    }
    lines.push("", "</details>");
  }

  if (comparison.analyzerReports.length > 0 || options.artifactName) {
    lines.push("");
    const reportList =
      comparison.analyzerReports.length > 0
        ? comparison.analyzerReports.map((r) => `\`${r}\``).join(", ")
        : "`client.html`";
    const artifactHint = options.artifactName
      ? ` (CI artifact: \`${options.artifactName}\`)`
      : "";
    lines.push(
      `> 📊 **Next.js Bundle Analyzer** reports generated: ${reportList}${artifactHint}.`,
    );
  }

  return `${lines.join("\n")}\n`;
}

// ── CLI entry point ──────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const cmd = parsed._[0];

  if (cmd === "measure") {
    const nextDir = parsed["next-dir"] ?? ".next";
    const stats = measureNextBuild(nextDir);
    const json = `${JSON.stringify(stats, null, 2)}\n`;
    if (parsed.out) {
      fs.mkdirSync(path.dirname(path.resolve(parsed.out)), { recursive: true });
      fs.writeFileSync(parsed.out, json, "utf8");
      console.log(`Wrote bundle stats to ${parsed.out}`);
    } else {
      process.stdout.write(json);
    }
    return;
  }

  if (cmd === "compare") {
    if (!parsed.base || !parsed.head) {
      console.error("Usage: bundle-size-diff.mjs compare --base <base.json> --head <head.json>");
      process.exit(1);
    }
    const base = JSON.parse(fs.readFileSync(parsed.base, "utf8"));
    const head = JSON.parse(fs.readFileSync(parsed.head, "utf8"));
    const warnKb = parsed["warn-kb"] ? Number(parsed["warn-kb"]) : 10;
    const failKb = parsed["fail-kb"] ? Number(parsed["fail-kb"]) : 50;
    const comparison = compareBundleStats(base, head, { warnKb, failKb });
    const markdown = renderMarkdownReport(comparison, {
      artifactName: typeof parsed.artifact === "string" ? parsed.artifact : undefined,
    });

    if (parsed.markdown) {
      fs.mkdirSync(path.dirname(path.resolve(parsed.markdown)), { recursive: true });
      fs.writeFileSync(parsed.markdown, markdown, "utf8");
      console.log(`Wrote bundle diff report to ${parsed.markdown}`);
    } else {
      process.stdout.write(markdown);
    }

    if (parsed["strict"] && comparison.hasFailure) {
      console.error(`Bundle size increase exceeded fail threshold (${failKb} kB gzip).`);
      process.exit(1);
    }
    return;
  }

  console.error(
    "Usage:\n" +
      "  node scripts/bundle-size-diff.mjs measure [--next-dir .next] [--out stats.json]\n" +
      "  node scripts/bundle-size-diff.mjs compare --base base.json --head head.json [--markdown diff.md]",
  );
  process.exit(1);
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main();
}
