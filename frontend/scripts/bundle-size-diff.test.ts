import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import {
  PR_COMMENT_MARKER,
  compareBundleStats,
  formatBytes,
  formatPercent,
  measureNextBuild,
  normalizeChunkKey,
  renderDeltaBar,
  renderMarkdownReport,
} from "./bundle-size-diff.mjs";

const tmpDirs: string[] = [];

function createMockNextBuild(
  files: Record<string, string>,
  appManifest?: Record<string, string[]>,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-next-bundle-"));
  tmpDirs.push(dir);

  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }

  if (appManifest) {
    fs.writeFileSync(
      path.join(dir, "app-build-manifest.json"),
      JSON.stringify({ pages: appManifest }, null, 2),
      "utf8",
    );
  }

  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("bundle-size-diff (#1100)", () => {
  it("normalizes hashed chunk filenames into stable keys", () => {
    expect(normalizeChunkKey("static/chunks/app/holder/page-a1b2c3d4e5f6.js")).toBe(
      "static/chunks/app/holder/page.js",
    );
    expect(normalizeChunkKey("static/css/9f8e7d6c5b4a.css")).toBe("static/css/9f8e7d6c5b4a.css");
    expect(normalizeChunkKey("static/chunks/stellar-vendor-deadbeef1234.js")).toBe(
      "static/chunks/stellar-vendor.js",
    );
  });

  it("formats byte sizes and percentages accurately", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.00 kB");
    expect(formatBytes(2048, { signed: true })).toBe("+2.00 kB");
    expect(formatBytes(-2048, { signed: true })).toBe("-2.00 kB");
    expect(formatPercent(1000, 1100)).toBe("+10.0%");
    expect(formatPercent(1000, 900)).toBe("-10.0%");
    expect(formatPercent(0, 500)).toBe("new");
    expect(formatPercent(500, 0)).toBe("removed");
    expect(renderDeltaBar(0)).toBe("·");
    expect(renderDeltaBar(15_000)).toContain("🟥");
    expect(renderDeltaBar(-15_000)).toContain("🟩");
  });

  it("measures Next.js routes, asset groups, chunks, and analyzer HTML reports", () => {
    const nextDir = createMockNextBuild(
      {
        "static/chunks/framework-11111111.js": "const a = 1;".repeat(200),
        "static/chunks/stellar-vendor-22222222.js": "export const s = 'stellar';".repeat(300),
        "static/chunks/app/page-33333333.js": "export default function Home(){return 1;}",
        "static/chunks/app/verify/page-44444444.js": "export default function Verify(){return 2;}",
        "static/css/app-55555555.css": "body{margin:0;padding:0}",
        "analyze/client.html": "<html>bundle analyzer</html>",
        "analyze/nodejs.html": "<html>server analyzer</html>",
      },
      {
        "/page": [
          "static/chunks/framework-11111111.js",
          "static/chunks/app/page-33333333.js",
          "static/css/app-55555555.css",
        ],
        "/verify/page": [
          "static/chunks/framework-11111111.js",
          "static/chunks/stellar-vendor-22222222.js",
          "static/chunks/app/verify/page-44444444.js",
        ],
        "/_not-found/page": ["static/chunks/framework-11111111.js"],
      },
    );

    const stats = measureNextBuild(nextDir) as unknown as {
      schemaVersion: number;
      routes: Record<string, { raw: number; gzip: number; files: number }>;
      assets: {
        vendorChunks: { count: number };
        appChunks: { count: number };
        sharedChunks: { count: number };
        totalCss: { count: number };
      };
      analyzerReports: string[];
    };

    expect(stats.schemaVersion).toBe(1);
    const routes = stats.routes as Record<string, { gzip: number }>;
    expect(Object.keys(routes).sort()).toEqual(["/", "/verify"]);
    expect(routes["/"].gzip).toBeGreaterThan(0);
    expect(routes["/verify"].gzip).toBeGreaterThan(routes["/"].gzip);
    expect(stats.assets.vendorChunks.count).toBe(1);
    expect(stats.assets.appChunks.count).toBe(2);
    expect(stats.assets.sharedChunks.count).toBe(1);
    expect(stats.assets.totalCss.count).toBe(1);
    expect(stats.analyzerReports).toEqual(["client.html", "nodejs.html"]);
  });

  it("compares base vs head builds and renders a PR Markdown diff report", () => {
    const baseDir = createMockNextBuild(
      {
        "static/chunks/app/page-aaaa1111.js": "console.log('home');",
        "static/chunks/app/verify/page-bbbb2222.js": "console.log('verify');",
      },
      {
        "/page": ["static/chunks/app/page-aaaa1111.js"],
        "/verify/page": ["static/chunks/app/verify/page-bbbb2222.js"],
      },
    );

    // Inflate /verify with non-compressible pseudo-random data to trigger warning
    const bigPayload = Array.from({ length: 2000 }, (_, i) => `v${i}=${(i * 7919) % 104729};`).join(
      "",
    );
    const headDir = createMockNextBuild(
      {
        "static/chunks/app/page-cccc3333.js": "console.log('home');",
        "static/chunks/app/verify/page-dddd4444.js": bigPayload,
        "analyze/client.html": "<html>treemap</html>",
      },
      {
        "/page": ["static/chunks/app/page-cccc3333.js"],
        "/verify/page": ["static/chunks/app/verify/page-dddd4444.js"],
      },
    );

    const baseStats = measureNextBuild(baseDir);
    const headStats = measureNextBuild(headDir);
    const comparison = compareBundleStats(baseStats, headStats, { warnKb: 1, failKb: 100 });

    expect(comparison.hasWarning).toBe(true);
    expect(comparison.hasFailure).toBe(false);
    expect(comparison.topChunkDiffs[0].chunk).toBe("static/chunks/app/verify/page.js");

    const md = renderMarkdownReport(comparison, { artifactName: "bundle-analyzer-report-abc" });
    expect(md).toContain(PR_COMMENT_MARKER);
    expect(md).toContain("## 🟡 Next.js Bundle Size Diff");
    expect(md).toContain("`/verify`");
    expect(md).toContain("bundle-analyzer-report-abc");
    expect(md).toContain("`client.html`");
  });

  it("wires .github/workflows/bundle-size-diff.yml to @next/bundle-analyzer and PR comment marker", () => {
    const workflowPath = path.resolve(__dirname, "../../.github/workflows/bundle-size-diff.yml");
    const workflow = fs.readFileSync(workflowPath, "utf8");
    expect(workflow).toContain('ANALYZE: "true"');
    expect(workflow).toContain("head/frontend/.next/analyze");
    expect(workflow).toContain("scripts/bundle-size-diff.mjs measure");
    expect(workflow).toContain("scripts/bundle-size-diff.mjs compare");
    expect(workflow).toContain(PR_COMMENT_MARKER);
  });
});
