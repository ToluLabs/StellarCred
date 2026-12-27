import { expect, test, type FrameLocator, type Page } from "@playwright/test";

function expectNoOverflow(frame: FrameLocator) {
  return expect
    .poll(() =>
      frame
        .locator("html")
        .evaluate((el) =>
          Math.max(el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight),
        ),
    )
    .toBeLessThanOrEqual(0);
}

async function openForeignEmbed(page: Page, baseURL: string, theme: string) {
  const badge = new URL("/badge", baseURL);
  badge.search = new URLSearchParams({
    theme,
    compact: "1",
    claim: "exceptionally-long-credential-label-to-test-the-layout",
  }).toString();

  await page.route("http://embed.test/fixture", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><body style="background:#ff00ff;color:#ff0">
        <iframe title="Verification badge" src="${badge.href.replaceAll("&", "&amp;")}"
          style="width:180px;height:60px;border:0;"></iframe>
      </body></html>`,
    }),
  );
  await page.goto("http://embed.test/fixture");
  return page.frameLocator("iframe");
}

test.describe("Public credential surface themes", () => {
  for (const { theme, opposite, badgeColor } of [
    { theme: "dark", opposite: "light", badgeColor: "rgb(13, 17, 23)" },
    { theme: "light", opposite: "dark", badgeColor: "rgb(248, 250, 252)" },
  ] as const) {
    test(`explicit ${theme} badge is readable inside a narrow external iframe`, async ({
      page,
      baseURL,
    }) => {
      await page.emulateMedia({ colorScheme: opposite });
      const frame = await openForeignEmbed(page, baseURL!, theme);
      const badge = frame.getByRole("link", { name: /StellarCred: .* Not Verified/i });
      await expect(badge).toHaveCSS("background-color", badgeColor);
      await expect(badge.locator(".credential-brand-mark")).toHaveCSS(
        "background-image",
        new RegExp(`stellarcred-${theme}\\.svg`),
      );
      await expect(frame.locator("header.nav")).toBeHidden();
      await expectNoOverflow(frame);
    });

    test(`verify and shared presets use the ${theme} mark at narrow widths`, async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 700 });
      await page.emulateMedia({ colorScheme: theme });

      for (const route of [
        "/verify",
        "/verify-preset?name=Verylongpresetnamewithoutanyspacesforcheckingwidth",
      ]) {
        await page.goto(route);
        const header = page.locator(".credential-page-heading");
        await expect(header.getByRole("heading", { level: 1 })).toBeVisible();
        await expect(header.locator(".credential-brand-mark")).toHaveCSS(
          "background-image",
          new RegExp(`stellarcred-${theme}\\.svg`),
        );
        await expect
          .poll(() => header.evaluate((el) => el.scrollWidth - el.clientWidth))
          .toBeLessThanOrEqual(0);
      }
    });
  }

  test("auto badge follows media changes without a reload", async ({ page, baseURL }) => {
    await page.emulateMedia({ colorScheme: "light" });
    const frame = await openForeignEmbed(page, baseURL!, "auto");
    const mark = frame.locator(".credential-brand-mark");
    await expect(mark).toHaveCSS("background-image", /stellarcred-light\.svg/);
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(mark).toHaveCSS("background-image", /stellarcred-dark\.svg/);
    await expectNoOverflow(frame);
  });
});
