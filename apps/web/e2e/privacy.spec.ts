import { expect, test } from "@playwright/test";

/**
 * The privacy policy, as Google Play and the App Store will meet it.
 *
 * Their requirements are specific and each one is checkable: a publicly
 * reachable URL, no login, a standard non-editable web page rather than a PDF
 * or a download, and a policy that actually describes THIS app's data. A
 * reviewer opens the link cold — no wallet, no account, often no JavaScript —
 * so the page is served outside the app bundle and must not need any of them.
 */

test("the policy is served at a clean path, without the app", async ({ page }) => {
  const response = await page.goto("/privacy");
  expect(response?.status()).toBe(200);
  // A standard HTML page, not a PDF or a file download.
  expect(response?.headers()["content-type"] ?? "").toContain("text/html");

  await expect(page).toHaveTitle(/Privacy Policy/i);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Litho Vault Privacy Policy");

  // It must stand alone: the SPA's shell is the thing it must NOT be, because
  // /privacy falling through to index.html is the failure mode here — the app is
  // hash-routed, so a reviewer would land on the home screen instead.
  await expect(page.locator("#root")).toHaveCount(0);

  // The disclosures the stores check for: who receives data, and the fact that
  // the app holds no keys.
  const body = page.locator("body");
  await expect(body).toContainText("private keys");
  await expect(body).toContainText("api.coinbase.com");
  await expect(body).toContainText("rpc-mainnet.litho.ai");
  await expect(body).toContainText("lithovault.ai/indexer");
  // A contact route is expected for data questions.
  await expect(page.locator('a[href^="mailto:"]')).toHaveCount(1);
});

test("the policy renders with JavaScript disabled", async ({ browser }) => {
  // Reviewers and crawlers do not always run scripts, and this page has no
  // reason to need them. If it ever starts to, this fails rather than the
  // submission.
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto("/privacy");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Litho Vault Privacy Policy");
  await expect(page.locator("body")).toContainText("self-custodial");
  await context.close();
});

test("the site links to the policy from the sidebar", async ({ page }) => {
  await page.goto("/");
  const link = page.getByTestId("privacy-link");
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", "/privacy");
});
