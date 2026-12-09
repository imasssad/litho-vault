import { expect, test } from "@playwright/test";
import { Wallet } from "ethers";
import { createVaultViaUi, fund, signerPage } from "./fixtures";

// Screenshots of every screen for docs and store listings: `npm run screenshots -w @litho-vault/web`.
// Skipped in normal test runs.
const OUT = process.env.SHOT_DIR ?? "screenshots";

test.skip(!process.env.SCREENSHOTS, "set SCREENSHOTS=1 to capture screenshots");

test("screenshots of every screen", async ({ browser }) => {
  const alice = await signerPage(browser, 1);
  await alice.setViewportSize({ width: 1360, height: 900 });
  // Dark is the Thanos default theme.
  await alice.emulateMedia({ colorScheme: "dark" });
  const shot = async (name: string) => {
    await alice.waitForTimeout(1200);
    // Full-page captures of a scrolled page draw the sticky header and sidebar mid-page.
    await alice.evaluate(() => window.scrollTo(0, 0));
    await alice.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });
  };
  await shot("01-vaults-empty");
  await alice.goto("/app#/create");
  await shot("02-create-vault");
  const vault = await createVaultViaUi(alice, [1, 2, 3], 2, "Treasury");
  await fund(vault, "25");
  await alice.goto(`/app#/v/${vault}`);
  await alice.reload();
  await shot("03-overview");
  await alice.goto(`/app#/v/${vault}/new`);
  await alice.getByTestId("draft-to").fill(Wallet.createRandom().address);
  await alice.getByTestId("draft-amount").fill("1.5");
  await expect(alice.getByTestId("review-simulation")).toContainText("succeeded");
  await shot("04-new-transaction-review");
  await alice.getByTestId("propose").click();
  await alice.waitForURL(/\/proposals\/\d+/);
  await shot("05-proposal-detail");
  // The second signer approves and executes: the transfer goes through on the chain.
  const proposalPath = alice.url().split("#")[1]!;
  const bob = await signerPage(browser, 2, proposalPath);
  await bob.setViewportSize({ width: 1360, height: 900 });
  await bob.emulateMedia({ colorScheme: "dark" });
  await bob.getByTestId("approve").click();
  await expect(bob.getByTestId("state-badge").first()).toHaveText("Ready to execute");
  await bob.waitForTimeout(1200);
  await bob.evaluate(() => window.scrollTo(0, 0));
  await bob.screenshot({ path: `${OUT}/05b-approved-ready.png`, fullPage: true });
  await bob.getByTestId("execute").click();
  await expect(bob.getByTestId("state-badge").first()).toHaveText("Executed");
  await bob.waitForTimeout(1200);
  await bob.evaluate(() => window.scrollTo(0, 0));
  await bob.screenshot({ path: `${OUT}/05c-executed.png`, fullPage: true });
  await bob.close();
  for (const [n, p] of [["06-proposals", "proposals"], ["07-signers", "signers"], ["08-policies", "policies"], ["09-recovery", "recovery"], ["10-agents-ai", "agents"], ["11-history", "history"]]) {
    await alice.goto(`/app#/v/${vault}/${p}`);
    await shot(n!);
  }
  await alice.goto("/app#/");
  await shot("12-vaults");
  await alice.goto("/app#/import");
  await shot("13-import");
  await alice.goto("/app#/settings");
  await shot("14-settings");

  // Connect dialog over a long page, without a wallet.
  const guest = await browser.newPage({ viewport: { width: 1360, height: 900 }, colorScheme: "dark" });
  await guest.goto("/app#/create");
  await guest.getByRole("button", { name: "Connect wallet" }).first().click();
  await guest.waitForTimeout(800);
  await guest.screenshot({ path: `${OUT}/17-connect-dialog.png` });
  await guest.close();

  // The theme switch, now in Settings → Appearance: explicit light, then back to the system.
  await alice.goto("/app#/settings");
  await alice.getByTestId("theme-light").click();
  await shot("18-theme-light-chosen");
  await alice.getByTestId("theme-system").click();

  // Light theme and phone width.
  await alice.emulateMedia({ colorScheme: "light" });
  await alice.goto(`/app#/v/${vault}/proposals`);
  await alice.goto(`/app#/v/${vault}`);
  await shot("15-overview-light");
  await alice.setViewportSize({ width: 390, height: 844 });
  await alice.emulateMedia({ colorScheme: "dark" });
  await shot("16-overview-phone");
});
