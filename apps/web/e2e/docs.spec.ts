import { expect, test } from "@playwright/test";

/**
 * The user guide, behind the sidebar's "Docs" link.
 *
 * Like /privacy and /terms it is a standalone page served outside the app bundle: a reader following
 * the link from a store listing, a support reply or a search result has no wallet and may have no
 * JavaScript. It is generated from docs/USER_GUIDE.md, and CI separately fails if the two disagree
 * (`npm run docs:check`), so these tests cover what that cannot: that the result is a page a
 * browser can actually use.
 */

test("the guide is served at a clean path, without the app", async ({ page }) => {
  const response = await page.goto("/docs");
  expect(response?.status()).toBe(200);
  expect(response?.headers()["content-type"] ?? "").toContain("text/html");

  await expect(page).toHaveTitle(/User guide/i);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("user guide");
  // /docs falling through to index.html is the failure mode: the app is hash-routed, so a reader
  // would land on the home screen instead of the guide.
  await expect(page.locator("#root")).toHaveCount(0);
});

test("the guide renders with JavaScript disabled", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto("/docs");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("user guide");
  await expect(page.locator("body")).toContainText("Connect a wallet");
  await context.close();
});

test("every entry in the contents list goes somewhere", async ({ page }) => {
  await page.goto("/docs");
  const links = page.locator("nav.toc a");
  const count = await links.count();
  expect(count).toBeGreaterThanOrEqual(8);

  // A contents entry whose anchor does not exist scrolls nowhere and says nothing, so it has to
  // be checked rather than assumed: the ids are derived from the headings, and a rename would
  // break them silently. An attribute selector, not `#id`: several ids start with a digit
  // ("1-connect-a-wallet"), which is valid HTML and works in a fragment link but is not a valid
  // CSS identifier.
  for (let i = 0; i < count; i++) {
    const href = (await links.nth(i).getAttribute("href")) ?? "";
    expect(href).toMatch(/^#[a-z0-9-]+$/);
    await expect(page.locator(`[id="${href.slice(1)}"]`), `anchor ${href}`).toHaveCount(1);
  }

  // And one that has to be USED: the last entry is far below the fold, so following it only works
  // if the anchor is real and the browser scrolls to it.
  const last = links.nth(count - 1);
  const target = page.locator(`[id="${((await last.getAttribute("href")) ?? "").slice(1)}"]`);
  await expect(target).not.toBeInViewport();
  await last.click();
  await expect(target).toBeInViewport();
});

test("the page shows the guide, not its markdown source", async ({ page }) => {
  await page.goto("/docs");
  const text = await page.locator("main").innerText();
  // Literal markdown punctuation on a public page is how a renderer failure shows up.
  expect(text).not.toContain("**");
  expect(text).not.toContain("`");
  expect(text).not.toMatch(/^\s*\|.*\|\s*$/m);

  // Structure that only exists if the tables and the code block rendered as such.
  expect(await page.locator("table").count()).toBeGreaterThanOrEqual(3);
  await expect(page.locator("pre code").first()).toContainText("https://lithovault.ai/#/v/");
});

test("the sidebar links to the guide, and the guide reaches the rest of the site", async ({ page }) => {
  await page.goto("/app");
  const link = page.getByTestId("docs-link");
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", "/docs");
  // Same treatment as the other two: a new tab, and no opener for a page that is not the app.
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", /noopener/);
  // All three are in the footer together.
  await expect(page.getByTestId("privacy-link")).toBeVisible();
  await expect(page.getByTestId("terms-link")).toBeVisible();

  await page.goto("/docs");
  await expect(page.getByRole("link", { name: "Privacy Policy" })).toHaveAttribute("href", "/privacy");
  await expect(page.getByRole("link", { name: "Terms of Use" })).toHaveAttribute("href", "/terms");
  await expect(page.getByRole("link", { name: /Open Litho Vault/ })).toHaveAttribute("href", "/");
});
