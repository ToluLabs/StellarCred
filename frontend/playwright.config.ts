import { defineConfig, devices } from "@playwright/test";

const port = process.env.PORT ?? "3100";
const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? `http://localhost:${port}`;

// Deterministic stub contract IDs for the test environment. These are valid
// StrKey-encoded contract IDs (derived from fixed 32-byte seeds), so the app's
// client-side Contract/Address parsing behaves the same as in production.
// Keep them in sync with `E2E_CONTRACT_IDS` in e2e/helpers/fixtures.ts and
// the frontend build env in .github/workflows/ci.yml.
const stubEnv: Record<string, string> = {
  PORT: port,
  NEXT_PUBLIC_PROOF_REGISTRY_ID:
    process.env.NEXT_PUBLIC_PROOF_REGISTRY_ID ||
    "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526",
  NEXT_PUBLIC_ISSUER_REGISTRY_ID:
    process.env.NEXT_PUBLIC_ISSUER_REGISTRY_ID ||
    "CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ",
  NEXT_PUBLIC_CREDENTIAL_VERIFIER_ID:
    process.env.NEXT_PUBLIC_CREDENTIAL_VERIFIER_ID ||
    "CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGCK3",
  NEXT_PUBLIC_GATED_POOL_ID:
    process.env.NEXT_PUBLIC_GATED_POOL_ID ||
    "CACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAINCW",
  NEXT_PUBLIC_ISSUER_ADDRESS:
    process.env.NEXT_PUBLIC_ISSUER_ADDRESS ||
    "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  NEXT_PUBLIC_STELLAR_NETWORK:
    process.env.NEXT_PUBLIC_STELLAR_NETWORK || "testnet",
  NEXT_PUBLIC_RPC_URL:
    process.env.NEXT_PUBLIC_RPC_URL ||
    "https://soroban-testnet.stellar.org",
};

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI
    ? [["github"], ["html", { open: "never" }]]
    : "list",
  use: {
    baseURL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: process.env.PLAYWRIGHT_BASE_URL
    ? undefined
    : {
        command: `pnpm exec next start -p ${port}`,
        url: baseURL,
        reuseExistingServer: !process.env.CI,
        timeout: 120_000,
        env: stubEnv,
      },
});
