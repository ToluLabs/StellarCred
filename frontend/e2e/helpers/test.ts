/**
 * Shared Playwright `test` for the deterministic frontend flow suite.
 *
 * Auto-installs the offline test environment before every test:
 *   - mocked Soroban RPC (no Stellar testnet access)
 *   - empty `/api/issuers` response (no server-side RPC wait)
 *   - stub prover worker (no WASM proving in UI flow tests)
 *
 * Tests can request `{ rpcState }` to inspect RPC methods / submitted XDR.
 */

import { test as base, expect } from "@playwright/test";
import { mockIssuersApi } from "./network";
import { installStubProverWorker } from "./prover";
import { mockSorobanRpc, type RpcMockState } from "./rpc";

export const test = base.extend<{ rpcState: RpcMockState }>({
  rpcState: [
    async ({ page }, use) => {
      const state = await mockSorobanRpc(page);
      await mockIssuersApi(page);
      await installStubProverWorker(page);
      await use(state);
    },
    { auto: true },
  ],
});

export { expect };
