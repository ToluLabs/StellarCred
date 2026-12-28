/**
 * Small API mocks for deterministic E2E flows.
 *
 * `/api/issuers` is stubbed so the verify page does not wait on a server-side
 * RPC call, and `/api/issue` returns the fixed age credential for the signup
 * onboarding flow.
 */

import type { Page } from "@playwright/test";
import type { Credential } from "../../lib/credential";
import { E2E_WALLET, UNPROVED_AGE_CREDENTIAL } from "./fixtures";

const JSON_HEADERS = { "content-type": "application/json" };

export async function mockIssuersApi(page: Page): Promise<void> {
  await page.route("**/api/issuers", (route) =>
    route.fulfill({
      status: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({ issuers: [] }),
    }),
  );
}

export async function mockIssueApi(page: Page): Promise<void> {
  await page.route("**/api/issue", async (route) => {
    const raw = route.request().postData();
    const body = (raw ? JSON.parse(raw) : {}) as {
      credential_types?: string[];
      holder?: string;
    };
    const type = (body.credential_types?.[0] ?? "age") as Credential["type"];
    const holder = body.holder ?? E2E_WALLET;

    await route.fulfill({
      status: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        credentials: [
          { ...UNPROVED_AGE_CREDENTIAL, type, holder },
        ],
      }),
    });
  });
}
