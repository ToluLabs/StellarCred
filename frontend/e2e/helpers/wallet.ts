/**
 * Mock wallet + browser-state helpers for the deterministic E2E flows.
 *
 * The mock implements the Rabet hot-wallet API the Stellar Wallets Kit talks
 * to (`window.rabet.connect()` / `window.rabet.sign(xdr, network)`), so tests
 * use the real wallet-picker UI without a browser extension or private key.
 */

import type { Locator, Page } from "@playwright/test";
import { E2E_WALLET } from "./fixtures";

export const STORAGE_KEYS = {
  onboarding: "stellarcred:onboarding",
  onboardingLegacy: "stellarcred_onboarding_seen",
  walletId: "stellarcred:wallet-id",
  credentials: "stellarcred:credentials",
} as const;

export interface SeedStateOptions {
  /** Seed `stellarcred:credentials` with this list. */
  credentials?: readonly unknown[];
  /** Pre-seed a saved wallet ID (simulates a returning, signed-in user). */
  walletId?: string;
  /** Dismiss the onboarding tour/wizard (default true). */
  onboardingDismissed?: boolean;
}

/**
 * Seed localStorage once per browser context/tab, before the first page
 * script runs. A sessionStorage marker stops the init script from re-seeding
 * on reload, so reload tests observe what the app itself persisted.
 */
export async function seedBrowserState(
  page: Page,
  options: SeedStateOptions = {},
): Promise<void> {
  const payload = {
    credentials: options.credentials ?? null,
    walletId: options.walletId ?? null,
    onboardingDismissed: options.onboardingDismissed ?? true,
    keys: STORAGE_KEYS,
  };

  await page.addInitScript(({ credentials, walletId, onboardingDismissed, keys }) => {
    const marker = "stellarcred:e2e-seeded";
    if (sessionStorage.getItem(marker) === "1") return;
    sessionStorage.setItem(marker, "1");

    if (onboardingDismissed) {
      localStorage.setItem(
        keys.onboarding,
        JSON.stringify({ step: 4, dismissed: true, completed: true }),
      );
      localStorage.setItem(keys.onboardingLegacy, "1");
    }
    if (walletId) localStorage.setItem(keys.walletId, walletId);
    if (credentials) {
      localStorage.setItem(keys.credentials, JSON.stringify(credentials));
    }
  }, payload);
}

/**
 * Inject a Rabet-compatible wallet API on every document load. The wallet
 * reports `address` on connect and returns the same XDR from sign(), while
 * recording every sign request on `window.__e2eWalletCalls`.
 */
export async function injectRabetWallet(
  page: Page,
  address: string = E2E_WALLET,
): Promise<void> {
  await page.addInitScript(({ walletAddress }) => {
    const w = window as unknown as {
      __e2eWalletCalls?: Array<{ type: string; xdr?: string }>;
      rabet?: unknown;
    };
    w.__e2eWalletCalls = [];
    w.rabet = {
      connect: async () => ({ publicKey: walletAddress }),
      sign: async (xdr: string) => {
        w.__e2eWalletCalls?.push({ type: "sign", xdr });
        return { xdr };
      },
      disconnect: async () => {},
    };
  }, { walletAddress: address });
}

/** Open the Stellar Wallets Kit picker from `trigger` and pick Rabet. */
export async function connectWalletViaPicker(
  page: Page,
  trigger: Locator,
): Promise<void> {
  await trigger.click();
  const rabetOption = page.getByText("Rabet", { exact: true });
  await rabetOption.waitFor({ state: "visible" });
  await rabetOption.click();
}

/** Wallet calls recorded by the injected Rabet mock. */
export async function getWalletCalls(
  page: Page,
): Promise<Array<{ type: string; xdr?: string }>> {
  return page.evaluate(
    () =>
      (window as unknown as {
        __e2eWalletCalls?: Array<{ type: string; xdr?: string }>;
      }).__e2eWalletCalls ?? [],
  );
}
