import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import {
  createSeededRng,
  evaluateFuzzResponse,
  generateFuzzCases,
  isLoopbackUrl,
  parseCliArgs,
  runFuzzHarness,
} from "../scripts/fuzz-api-gateway.mjs";

/**
 * Helper to start an ephemeral in-process HTTP server on 127.0.0.1:0.
 */
async function withMockServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("fuzz-api-gateway (#1096)", () => {
  it("generates identical fuzz cases for the same seed and diverges for different seeds", () => {
    const rngA = createSeededRng(42);
    const rngB = createSeededRng(42);
    assert.deepEqual(
      [rngA(), rngA(), rngA()],
      [rngB(), rngB(), rngB()],
      "seeded PRNG must be deterministic"
    );

    const casesA = generateFuzzCases({ profile: "frontend", seed: 1337, iterations: 24 });
    const casesB = generateFuzzCases({ profile: "frontend", seed: 1337, iterations: 24 });
    const casesC = generateFuzzCases({ profile: "frontend", seed: 9999, iterations: 24 });

    assert.equal(casesA.length, 24);
    assert.deepEqual(casesA, casesB);
    assert.notDeepEqual(casesA, casesC);

    const indexerCases = generateFuzzCases({ profile: "indexer", seed: 2026, iterations: 20 });
    assert.equal(indexerCases.length, 20);
    assert.ok(indexerCases.some((c) => c.endpointPath === "/recent"));
    assert.ok(indexerCases.some((c) => c.endpointPath === "/webhooks/subscriptions" && c.requiresAuth));
  });

  it("enforces loopback-only safety guard unless allowRemote is explicitly set", async () => {
    assert.equal(isLoopbackUrl("http://127.0.0.1:3000"), true);
    assert.equal(isLoopbackUrl("http://localhost:4000"), true);
    assert.equal(isLoopbackUrl("http://[::1]:3000"), true);
    assert.equal(isLoopbackUrl("https://api.stellarcred.example"), false);
    assert.equal(isLoopbackUrl("ftp://127.0.0.1:3000"), false);
    assert.equal(isLoopbackUrl("not-a-url"), false);

    await assert.rejects(
      () =>
        runFuzzHarness({
          baseUrl: "https://api.stellarcred.example",
          profile: "frontend",
          iterations: 2,
        }),
      /Refusing to fuzz non-loopback target/
    );
  });

  it("passes with zero findings against a hardened mock API gateway", async () => {
    await withMockServer(
      (req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        const protectedPaths = new Set([
          "/api/webhooks/issuance",
          "/api/admin/audit",
          "/api/admin/exports",
        ]);

        // Drain request body cleanly
        req.on("data", () => {});
        req.on("end", () => {
          res.setHeader("content-type", "application/json");
          if (protectedPaths.has(url.pathname)) {
            res.statusCode = 401;
            res.end(JSON.stringify({ error: "Unauthorized" }));
            return;
          }
          if (!["GET", "POST"].includes(req.method || "")) {
            res.statusCode = 405;
            res.end(JSON.stringify({ error: "Method Not Allowed" }));
            return;
          }
          res.statusCode = 400;
          res.end(JSON.stringify({ error: "Bad Request" }));
        });
      },
      async (baseUrl) => {
        const report = await runFuzzHarness({
          baseUrl,
          profile: "frontend",
          seed: 777,
          iterations: 30,
        });

        assert.equal(report.passed, true, `unexpected findings: ${JSON.stringify(report.findings)}`);
        assert.equal(report.findingCount, 0);
        assert.equal(report.executedCases, 30);
        assert.equal(report.seed, 777);
      }
    );
  });

  it("detects 5xx crashes, secret/stack leakage, auth bypass, and invalid JSON responses", async () => {
    const customEndpoints = [
      { path: "/api/crash", method: "POST", requiresAuth: false, bodyFields: ["x"] },
      { path: "/api/admin/secret", method: "GET", requiresAuth: true, queryKeys: ["limit"] },
      { path: "/api/bad-json", method: "GET", requiresAuth: false, queryKeys: ["cursor"] },
    ];

    await withMockServer(
      (req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        req.on("data", () => {});
        req.on("end", () => {
          if (url.pathname === "/api/crash") {
            res.statusCode = 500;
            res.setHeader("content-type", "text/plain");
            res.end(
              "TypeError: Cannot read properties of undefined\n    at Object.handler (/app/node_modules/pkg/index.js:42:10)\nISSUER_PRIVATE_KEY leaked"
            );
            return;
          }
          if (url.pathname === "/api/admin/secret") {
            // Bug: returns 200 without verifying auth
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.statusCode = 400;
          res.setHeader("content-type", "application/json");
          res.end("{not valid json");
        });
      },
      async (baseUrl) => {
        const report = await runFuzzHarness({
          baseUrl,
          profile: "frontend",
          seed: 123,
          iterations: 3,
          endpoints: customEndpoints,
        });

        assert.equal(report.passed, false);
        assert.equal(report.findingCount, 3);

        const crashFinding = report.findings.find((f) => f.caseIndex === 0);
        assert.ok(crashFinding);
        const crashInvariants = crashFinding.violations.map((v) => v.invariant);
        assert.ok(crashInvariants.includes("no_5xx_error"));
        assert.ok(crashInvariants.includes("no_sensitive_leak"));

        const authFinding = report.findings.find((f) => f.caseIndex === 1);
        assert.ok(authFinding);
        assert.ok(authFinding.violations.some((v) => v.invariant === "auth_enforced"));

        const jsonFinding = report.findings.find((f) => f.caseIndex === 2);
        assert.ok(jsonFinding);
        assert.ok(jsonFinding.violations.some((v) => v.invariant === "valid_json_response"));

        // Verify deterministic single-case replay reproduces only case #1
        const replay = await runFuzzHarness({
          baseUrl,
          profile: "frontend",
          seed: 123,
          iterations: 3,
          caseIndex: 1,
          endpoints: customEndpoints,
        });
        assert.equal(replay.executedCases, 1);
        assert.equal(replay.findingCount, 1);
        assert.equal(replay.findings[0].caseIndex, 1);
        assert.match(replay.findings[0].reproduceCmd, /--seed 123 --iterations 3 --case 1$/);
      }
    );
  });

  it("parses CLI arguments and evaluates SQL error leaks cleanly", () => {
    const parsed = parseCliArgs([
      "--base-url",
      "http://localhost:4000",
      "--profile",
      "indexer",
      "--seed",
      "555",
      "--iterations",
      "40",
      "--case",
      "7",
      "--allow-remote",
    ]);
    assert.equal(parsed.baseUrl, "http://localhost:4000");
    assert.equal(parsed.profile, "indexer");
    assert.equal(parsed.seed, 555);
    assert.equal(parsed.iterations, 40);
    assert.equal(parsed.caseIndex, 7);
    assert.equal(parsed.allowRemote, true);

    const evalRes = evaluateFuzzResponse(
      { method: "GET", path: "/claims", category: "type_confusion", requiresAuth: false, endpointPath: "/claims" },
      { status: 400, headers: { "content-type": "application/json" }, body: '{"error":"SQLITE_ERROR: near \\"foo\\""}' }
    );
    assert.equal(evalRes.passed, false);
    assert.ok(evalRes.violations.some((v) => v.invariant === "no_sensitive_leak"));
  });
});
