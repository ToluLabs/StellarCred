/**
 * E2E flow tests: signup (onboarding), login/session, and wallet connection.
 *
 * StellarCred has wallet-based accounts (no email/password), so:
 *   - "signup"  = first-run onboarding wizard: connect wallet -> get demo
 *                 credential -> finish onboarding.
 *   - "login"   = connect a wallet to the verify page, restore the saved
 *                 wallet session on reload, and log out by disconnecting.
 *   - "wallet connection" = connect from the holder page and replace preview
 *                 data with the seeded real credentials.
 *
 * All network calls are mocked by the shared `test` fixture (see helpers/).
 */

import { test, expect } from "../helpers/test";
import {
  ACTIVE_PROVED_CREDENTIAL,
  E2E_NOW_MS,
  E2E_WALLET,
} from "../helpers/fixtures";
import { mockIssueApi } from "../helpers/network";
import {
  connectWalletViaPicker,
  injectRabetWallet,
  seedBrowserState,
  STORAGE_KEYS,
} from "../helpers/wallet";

const VERIFY_CONNECT_PROMPT =
  "Connect your wallet to request credentials for your address.";
const VERIFY_CARD_ISSUED_TO = `${E2E_WALLET.slice(0, 6)}…${E2E_WALLET.slice(-4)}`;
const HEADER_WALLET_ADDRESS = `${E2E_WALLET.slice(0, 4)}…${E2E_WALLET.slice(-4)}`;

function verifyCard(page: import("@playwright/test").Page) {
  return page.locator(".card", { hasText: VERIFY_CONNECT_PROMPT });
}

test.describe("Signup flow (first-run onboarding)", () => {
  test("new user completes onboarding: wallet, demo credential, and dashboard", async ({
    page,
  }) => {
    await page.clock.setFixedTime(new Date(E2E_NOW_MS));
    await injectRabetWallet(page);
    await mockIssueApi(page);

    await page.goto("/");

    // First visit shows the spotlight tour on top. Dismiss it to reach the
    // onboarding wizard underneath.
    const tour = page.getByRole("dialog", { name: "Onboarding tour" });
    await expect(tour).toBeVisible();
    await tour.getByRole("button", { name: "Skip tour" }).click();
    await expect(tour).toBeHidden();

    const wizard = page.getByRole("dialog", { name: "Onboarding wizard" });
    await expect(wizard).toBeVisible();
    await expect(
      wizard.getByRole("heading", { name: "Welcome to StellarCred" }),
    ).toBeVisible();

    // Step 1: welcome -> connect wallet
    await wizard.getByRole("button", { name: "Next" }).click();
    await expect(
      wizard.getByRole("heading", { name: "Connect your wallet" }),
    ).toBeVisible();
    await connectWalletViaPicker(
      page,
      wizard.getByRole("button", { name: "Connect wallet" }),
    );
    await expect(wizard.getByText("Wallet connected")).toBeVisible();

    // Step 2: get demo credential (mocked /api/issue)
    await wizard.getByRole("button", { name: "Next" }).click();
    await expect(
      wizard.getByRole("heading", { name: "Get a demo credential" }),
    ).toBeVisible();
    await wizard.getByRole("button", { name: "Get age credential" }).click();
    await expect(wizard.getByText("Credential held")).toBeVisible();

    // Step 3: generate proof (links to the holder dashboard)
    await wizard.getByRole("button", { name: "Next" }).click();
    await expect(
      wizard.getByRole("heading", { name: "Generate a proof" }),
    ).toBeVisible();
    await expect(
      wizard.getByRole("link", { name: "Go to dashboard" }),
    ).toBeVisible();

    // Step 4: unlock / finish
    await wizard.getByRole("button", { name: "Next" }).click();
    await expect(
      wizard.getByRole("heading", { name: "You're verified!" }),
    ).toBeVisible();
    await wizard.getByRole("button", { name: "Get started" }).click();
    await expect(wizard).toBeHidden();

    // Onboarding, wallet session, and credential are persisted locally.
    const persisted = await page.evaluate((keys) => {
      const onboarding = JSON.parse(
        localStorage.getItem(keys.onboarding) ?? "{}",
      ) as { dismissed?: boolean; completed?: boolean };
      const credentials = JSON.parse(
        localStorage.getItem(keys.credentials) ?? "[]",
      ) as Array<{ type: string; holder: string }>;
      return {
        onboarding,
        walletId: localStorage.getItem(keys.walletId),
        credentials,
      };
    }, STORAGE_KEYS);

    expect(persisted.onboarding.completed || persisted.onboarding.dismissed).toBe(
      true,
    );
    expect(persisted.walletId).toBe("rabet");
    expect(persisted.credentials).toHaveLength(1);
    expect(persisted.credentials[0]?.type).toBe("age");
    expect(persisted.credentials[0]?.holder).toBe(E2E_WALLET);

    // The issued credential is visible on the holder dashboard.
    await page.goto("/holder");
    await expect(
      page.getByRole("heading", { name: "Your credentials" }),
    ).toBeVisible();
    await expect(page.getByText("Age Verified").first()).toBeVisible();
  });
});

test.describe("Wallet connection", () => {
  test("connects from the holder page and replaces previews with seeded credentials", async ({
    page,
  }) => {
    await page.clock.setFixedTime(new Date(E2E_NOW_MS));
    await seedBrowserState(page, {
      onboardingDismissed: true,
      credentials: [ACTIVE_PROVED_CREDENTIAL],
    });
    await injectRabetWallet(page);

    await page.goto("/holder");

    // Without a wallet the holder page shows preview data and a connect banner.
    const previewBanner = page.getByText(
      "Connect wallet to use your real credentials",
    );
    await expect(previewBanner).toBeVisible();
    await expect(page.getByText("Preview", { exact: true }).first()).toBeVisible();

    // Connect through the real wallet-picker UI using the injected Rabet mock.
    await connectWalletViaPicker(
      page,
      previewBanner.locator("xpath=..").getByRole("button"),
    );

    await expect(
      page.getByRole("button", {
        name: new RegExp(`Connected wallet ${HEADER_WALLET_ADDRESS}`),
      }),
    ).toBeVisible();
    await expect(previewBanner).toBeHidden();

    // Real seeded credentials replace the preview fixtures.
    await expect(page.getByText("Accredited Investor").first()).toBeVisible();
    await expect(page.getByText("Preview", { exact: true })).toHaveCount(0);
    expect(
      await page.evaluate(
        (key) => localStorage.getItem(key),
        STORAGE_KEYS.walletId,
      ),
    ).toBe("rabet");
  });
});

test.describe("Authentication (wallet login session)", () => {
  test("connects a wallet on the verify page and unlocks the request form", async ({
    page,
  }) => {
    await page.clock.setFixedTime(new Date(E2E_NOW_MS));
    await seedBrowserState(page, { onboardingDismissed: true });
    await injectRabetWallet(page);

    await page.goto("/verify");

    // Signed-out guard: the form is replaced by a connect prompt.
    await expect(page.getByText(VERIFY_CONNECT_PROMPT)).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Get credential|Verify identity/i }),
    ).toHaveCount(0);

    await connectWalletViaPicker(
      page,
      verifyCard(page).getByRole("button", {
        name: "Connect wallet",
        exact: true,
      }),
    );

    // Signed-in state: the address is shown and the form is available.
    await expect(page.getByText(VERIFY_CARD_ISSUED_TO)).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Get credential|Verify identity/i }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        (key) => localStorage.getItem(key),
        STORAGE_KEYS.walletId,
      ),
    ).toBe("rabet");
  });

  test("restores a saved wallet session after a full page reload", async ({
    page,
  }) => {
    await page.clock.setFixedTime(new Date(E2E_NOW_MS));
    await seedBrowserState(page, {
      onboardingDismissed: true,
      walletId: "rabet",
    });
    await injectRabetWallet(page);

    await page.goto("/verify");
    await expect(page.getByText(VERIFY_CARD_ISSUED_TO)).toBeVisible();

    await page.reload();

    // The wallet-context restore path reconnects from localStorage.
    await expect(page.getByText(VERIFY_CARD_ISSUED_TO)).toBeVisible();
    expect(
      await page.evaluate(
        (key) => localStorage.getItem(key),
        STORAGE_KEYS.walletId,
      ),
    ).toBe("rabet");
  });

  test("logs out by disconnecting the wallet and stays signed out on reload", async ({
    page,
  }) => {
    await page.clock.setFixedTime(new Date(E2E_NOW_MS));
    await seedBrowserState(page, {
      onboardingDismissed: true,
      walletId: "rabet",
    });
    await injectRabetWallet(page);

    await page.goto("/verify");
    await expect(page.getByText(VERIFY_CARD_ISSUED_TO)).toBeVisible();

    await page.getByRole("button", { name: /Connected wallet/ }).click();

    await expect(page.getByText(VERIFY_CONNECT_PROMPT)).toBeVisible();
    await expect(
      verifyCard(page).getByRole("button", {
        name: "Connect wallet",
        exact: true,
      }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        (key) => localStorage.getItem(key),
        STORAGE_KEYS.walletId,
      ),
    ).toBeNull();

    // A reload must not silently sign the user back in.
    await page.reload();
    await expect(page.getByText(VERIFY_CONNECT_PROMPT)).toBeVisible();
  });
});
