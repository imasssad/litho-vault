import { expect, test } from "@playwright/test";
import { createVaultViaUi, fund, signerPage } from "./fixtures";

// Every symbol brand/coinLogos.ts binds to a file, and the two it deliberately does not. The known
// token list (set in global-setup) holds one entry per symbol, so one screen shows every mark.
const BUNDLED = ["LITHO", "WLITHO", "JOT", "LAX", "COLLE", "IMAGE", "FGPT", "MUSA", "AGII", "LITBTC", "QTT", "DGN"];
const LETTERED = ["BLDR", "DOGE", "MLEP"];

test("every bundled coin mark renders as a picture that decoded, and the rest as a letter", async ({ browser }) => {
  const page = await signerPage(browser, 1);
  await page.goto("/app#/settings");
  // Matched on the row's own name, not on text anywhere in it: "Litho Vault factory" contains
  // "Litho" and would otherwise answer for LITHO.
  const row = (symbol: string) =>
    page.getByTestId("known-list").locator("li", { has: page.locator("strong", { hasText: new RegExp(`^${symbol}$`, "i") }) }).first();

  for (const symbol of BUNDLED) {
    const logo = row(symbol).locator("img.coin-icon-logo");
    await expect(logo, `${symbol} should show its bundled mark`).toHaveCount(1);
    // An <img> renders whether or not the file exists; only a decode proves the picture arrived.
    expect(await logo.evaluate((img: HTMLImageElement) => img.naturalWidth), `${symbol}'s mark did not decode`).toBeGreaterThan(0);
  }
  for (const symbol of LETTERED) {
    await expect(row(symbol).locator("span.coin-icon"), `${symbol} should fall back to the lettered coin`).toHaveCount(1);
    await expect(row(symbol).locator("img"), `${symbol} has no mark and must not show one`).toHaveCount(0);
  }

  // Two names for one asset share a picture; two different assets never do.
  const src = async (symbol: string) => row(symbol).locator("img.coin-icon-logo").getAttribute("src");
  expect(await src("WLITHO")).toBe(await src("LITHO"));
  const distinct = await Promise.all(BUNDLED.filter((s) => s !== "WLITHO").map(src));
  expect(new Set(distinct).size, "two different assets are showing the same picture").toBe(distinct.length);
});

test("every amount carries its coin's mark, and LITHO's is the picture, not a letter", async ({ browser }) => {
  const page = await signerPage(browser, 1);
  const vault = await createVaultViaUi(page, [1, 2], 2);
  await fund(vault, "3");
  await page.reload();

  // The balance, the vault header and the dashboard each showed a bare number before this.
  const balanceLogo = page.getByTestId("balance").locator("img.coin-icon-logo");
  await expect(balanceLogo).toHaveAttribute("title", "LITHO");
  expect(await balanceLogo.evaluate((img: HTMLImageElement) => img.naturalWidth), "LITHO's mark did not decode on the balance").toBeGreaterThan(0);
  await expect(page.getByTestId("vault-header").locator("img.coin-icon-logo")).toHaveCount(1);
  await page.goto("/app#/");
  // The mark belongs to the on-chain amount, which now sits under the converted total.
  await expect(page.getByTestId("dashboard-total-native").locator("img.coin-icon-logo")).toHaveCount(1);

  // A token with no bundled mark gets the lettered coin -- never a broken image.
  await page.goto("/app#/settings");
  const token = page.getByTestId("known-list").locator("li", { hasText: "MLEP" }).first();
  await expect(token.locator("span.coin-icon")).toHaveCount(1);
  await expect(token.locator("img")).toHaveCount(0);
});
