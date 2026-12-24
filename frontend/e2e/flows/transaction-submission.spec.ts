/**
 * E2E flow test: successful proof transaction submission (issue #743).
 *
 * Drives the full holder flow against deterministic mocks:
 *   1. Seeded wallet + unproved age credential in localStorage.
 *   2. Stub prover worker returns a proof immediately.
 *   3. Mock Soroban RPC answers ledger lookup, preflight simulation,
 *      sendTransaction, and getTransaction(SUCCESS).
 *   4. Mock Rabet wallet signs the prepared transaction XDR.
 *
 * Asserts the UI confirms the proof on-chain, shows the explorer link, and
 * persists the transaction hash, and that a submit_proof transaction envelope
 * was actually sent.
 */

import { TransactionBuilder } from "@stellar/stellar-sdk";
import { test, expect } from "../helpers/test";
import {
  E2E_NOW_MS,
  E2E_TX_HASH,
  UNPROVED_AGE_CREDENTIAL,
} from "../helpers/fixtures";
import {
  getWalletCalls,
  injectRabetWallet,
  seedBrowserState,
  STORAGE_KEYS,
} from "../helpers/wallet";

test.describe("Transaction submission", () => {
  test("holder proves a credential and submits it to ProofRegistry", async ({
    page,
    rpcState,
  }) => {
    test.setTimeout(30_000);

    await page.clock.setFixedTime(new Date(E2E_NOW_MS));
    await seedBrowserState(page, {
      onboardingDismissed: true,
      walletId: "rabet",
      credentials: [UNPROVED_AGE_CREDENTIAL],
    });
    await injectRabetWallet(page);

    await page.goto("/holder");

    await expect(
      page.getByRole("heading", { name: "Your credentials" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Ready to prove" }),
    ).toBeVisible();
    const card = page.locator(".cred-card", { hasText: "Age Verified" });
    await expect(card).toBeVisible();

    // Start the proving flow.
    await card.getByRole("button", { name: "Generate proof" }).click();
    await expect(page.getByText("Generate zero-knowledge proof")).toBeVisible();

    // The stub prover returns a proof; the submit button becomes available.
    const submitButton = page.getByRole("button", {
      name: "Submit to Stellar",
    });
    await expect(submitButton).toBeVisible({ timeout: 10_000 });

    // First click runs preflight simulation.
    await submitButton.click();
    await expect(page.getByText("Simulation passed — ready to sign")).toBeVisible({
      timeout: 10_000,
    });

    // Second click asks the wallet to sign and submits to the RPC.
    const signButton = page.getByRole("button", { name: /Sign & submit/ });
    await expect(signButton).toBeEnabled();
    await signButton.click();

    // Back on the list, the credential is now an active on-chain proof.
    await expect(
      page.getByRole("heading", { name: "Your credentials" }),
    ).toBeVisible({ timeout: 10_000 });
    await expect(
      page.getByRole("heading", { name: "On-chain · active proofs" }),
    ).toBeVisible();
    const explorerLink = page.locator(
      `a.cred-card__tx-link[href="https://stellar.expert/explorer/testnet/tx/${E2E_TX_HASH}"]`,
    );
    await expect(explorerLink).toBeVisible();

    // The transaction hash is persisted with the credential.
    const storedCredentials = await page.evaluate(
      (key) =>
        JSON.parse(localStorage.getItem(key) ?? "[]") as Array<{
          provedTxHash?: string;
        }>,
      STORAGE_KEYS.credentials,
    );
    expect(storedCredentials[0]?.provedTxHash).toBe(E2E_TX_HASH);

    // The RPC method sequence proves the real client transaction lifecycle ran.
    expect(rpcState.methods).toEqual(
      expect.arrayContaining([
        "getLatestLedger",
        "getLedgerEntries",
        "simulateTransaction",
        "sendTransaction",
        "getTransaction",
      ]),
    );
    expect(rpcState.methods.indexOf("simulateTransaction")).toBeLessThan(
      rpcState.methods.indexOf("sendTransaction"),
    );
    expect(rpcState.methods.indexOf("sendTransaction")).toBeLessThan(
      rpcState.methods.indexOf("getTransaction"),
    );

    // A single signed invokeHostFunction transaction was sent.
    expect(rpcState.sentTransactions).toHaveLength(1);
    const sentTx = TransactionBuilder.fromXDR(
      rpcState.sentTransactions[0],
      "Test SDF Network ; September 2015",
    ) as unknown as {
      source: string;
      operations: Array<{ type: string }>;
    };
    expect(sentTx.source).toBe(UNPROVED_AGE_CREDENTIAL.holder);
    expect(sentTx.operations).toHaveLength(1);
    expect(sentTx.operations[0]?.type).toBe("invokeHostFunction");

    // The wallet was asked to sign exactly once.
    const walletCalls = await getWalletCalls(page);
    expect(walletCalls.filter((call) => call.type === "sign")).toHaveLength(1);
  });
});
