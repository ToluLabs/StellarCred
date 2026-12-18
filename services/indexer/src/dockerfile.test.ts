import fs from "fs";
import path from "path";

describe("Indexer Dockerfile multi-stage optimization (#1099)", () => {
  const indexerDir = path.resolve(__dirname, "..");
  const dockerfilePath = path.join(indexerDir, "Dockerfile");
  const dockerignorePath = path.join(indexerDir, ".dockerignore");

  const dockerfile = fs.readFileSync(dockerfilePath, "utf8");
  const dockerignore = fs.readFileSync(dockerignorePath, "utf8");

  const stages = dockerfile
    .split(/\r?\n/)
    .filter((line) => /^\s*FROM\s+/i.test(line));

  const lastFromIndex = dockerfile.lastIndexOf("\nFROM ");
  const finalStage = lastFromIndex >= 0 ? dockerfile.slice(lastFromIndex) : dockerfile;

  it("uses a multi-stage build separating prod-deps, build, and production runtime", () => {
    expect(stages.length).toBeGreaterThanOrEqual(3);
    expect(stages[0]).toMatch(/AS\s+prod-deps/i);
    expect(stages[1]).toMatch(/AS\s+build/i);
    expect(stages[stages.length - 1]).toMatch(/AS\s+production/i);
  });

  it("uses a distroless nonroot runtime image with no shell or build tools", () => {
    expect(stages[stages.length - 1]).toMatch(
      /gcr\.io\/distroless\/nodejs20-debian12:nonroot/,
    );
    expect(finalStage).toMatch(/^\s*USER\s+nonroot\s*$/m);
    expect(finalStage).toMatch(/^\s*ENV\s+NODE_ENV=production\s*$/m);
    expect(finalStage).not.toMatch(/\bnpm\s+(ci|install)\b/);
    expect(finalStage).not.toMatch(/\bapt-get\b/);
    expect(finalStage).not.toMatch(/\bapk\b/);
  });

  it("copies only production node_modules, compiled dist, and writable data dir into final stage", () => {
    expect(finalStage).toContain("COPY --from=prod-deps");
    expect(finalStage).toContain("/app/node_modules ./node_modules");
    expect(finalStage).toContain("COPY --from=build");
    expect(finalStage).toContain("/app/dist ./dist");
    expect(finalStage).toContain("--chown=65532:65532");
  });

  it("uses an exec-form HEALTHCHECK compatible with distroless (no /bin/sh)", () => {
    expect(finalStage).toMatch(/HEALTHCHECK[\s\S]*CMD\s+\["\/nodejs\/bin\/node"/);
    expect(finalStage).toContain("http://localhost:3001/health");
  });

  it("excludes test files, local databases, and node_modules in .dockerignore", () => {
    expect(dockerignore).toContain("node_modules");
    expect(dockerignore).toContain("dist");
    expect(dockerignore).toContain("coverage");
    expect(dockerignore).toContain("src/**/*.test.ts");
    expect(dockerignore).toContain(".env");
  });
});
