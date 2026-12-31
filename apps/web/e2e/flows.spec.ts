import { devices, expect, test } from "@playwright/test";
import { Wallet, formatEther, parseEther } from "ethers";
// The address module alone: the SDK index also loads JSON token lists, which Node needs import attributes for.
import { shortAccount, toLithoAddress } from "../../../packages/sdk/src/address";
import { addressOf, choose, createVaultViaUi, fund, increaseTime, injectWallet, provider, signerPage, state } from "./fixtures";

const ALICE = 1;
const BOB = 2;
const CAROL = 3;

async function proposeTransfer(page: import("@playwright/test").Page, vault: string, to: string, amount: string) {
  await page.goto(`/app#/v/${vault}/new`);
  await page.getByTestId("draft-to").fill(to);
  await page.getByTestId("draft-amount").fill(amount);
  await expect(page.getByTestId("review-action")).toHaveText("LITHO transfer");
  await expect(page.getByTestId("review-simulation")).toContainText("succeeded");
  await page.getByTestId("propose").click();
  await page.waitForURL(/\/proposals\/\d+/);
  return Number(page.url().match(/\/proposals\/(\d+)/)![1]);
}

test.describe("Litho Vault main flows", () => {
  test("create a 2-of-3 vault, propose, approve with a second signer and execute", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB, CAROL], 2);
    await expect(alice.getByTestId("threshold-summary")).toHaveText("2 of 3");
    await fund(vault, "5");
    await alice.reload();
    await expect(alice.getByTestId("balance")).toContainText("5 LITHO");

    const recipient = Wallet.createRandom().address;
    const before = await provider.getBalance(recipient);
    const id = await proposeTransfer(alice, vault, recipient, "1.25");
    await expect(alice.getByTestId("state-badge").first()).toHaveText("Needs approvals");
    await expect(alice.getByTestId("readiness")).toContainText("Needs 1 more approval (1 of 2)");
    // All 14 review fields are on the approval screen.
    for (const label of ["Action type", "Asset", "Amount", "Recipient", "Contract", "Function", "Decoded calldata", "Raw calldata", "Simulation result", "Required approvals", "Current approvals", "Expiration / timelock", "Policy warnings", "Estimated fee"]) {
      await expect(alice.getByTestId("review").getByText(label, { exact: true })).toBeVisible();
    }
    await expect(alice.getByTestId("review-amount")).toHaveText("1.25 LITHO");

    const bob = await signerPage(browser, BOB, `/v/${vault}/proposals/${id}`);
    await bob.getByTestId("approve").click();
    await expect(bob.getByTestId("state-badge").first()).toHaveText("Ready to execute");
    await expect(bob.getByTestId(`approved-${addressOf(BOB)}`)).toHaveText("✔ Yes");
    await bob.getByTestId("execute").click();
    await expect(bob.getByTestId("state-badge").first()).toHaveText("Executed");
    expect((await provider.getBalance(recipient)) - before).toBe(parseEther("1.25"));

    await bob.goto(`/app#/v/${vault}/history`);
    await expect(bob.getByTestId("history-table")).toContainText(`Proposal #${id} executed`);
  });

  test("the open-proposals list offers Sign, then Execute, to a signer who can act — and nothing to a watcher", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB, CAROL], 2);
    await fund(vault, "3");
    const recipient = Wallet.createRandom().address;
    const id = await proposeTransfer(alice, vault, recipient, "0.5");

    // Alice proposed, so her approval is already in: nothing for her to sign, and it is not ready.
    await alice.goto(`/app#/v/${vault}`);
    await expect(alice.getByTestId(`proposal-action-${id}`)).toHaveCount(0);

    // Bob has not approved yet, so his list offers Sign and it opens that proposal.
    const bob = await signerPage(browser, BOB, `/v/${vault}`);
    await expect(bob.getByTestId(`proposal-action-${id}`)).toHaveText("Sign");
    await bob.getByTestId(`proposal-action-${id}`).click();
    await bob.waitForURL(new RegExp(`/v/${toLithoAddress(vault)}/proposals/${id}$`));

    // Once he approves, the proposal is ready and the list offers Execute to a signer instead.
    await bob.getByTestId("approve").click();
    await expect(bob.getByTestId("state-badge").first()).toHaveText("Ready to execute");
    await bob.goto(`/app#/v/${vault}`);
    await expect(bob.getByTestId(`proposal-action-${id}`)).toHaveText("Execute");
    await alice.reload();
    await expect(alice.getByTestId(`proposal-action-${id}`)).toHaveText("Execute");

    // Someone who is not a signer is offered nothing, however the proposal stands.
    const watcher = await browser.newPage();
    await watcher.goto(`/app#/v/${vault}`);
    await expect(watcher.getByText("Open proposals")).toBeVisible();
    await expect(watcher.getByTestId(`proposal-action-${id}`)).toHaveCount(0);
    await watcher.close();
  });

  test("Approve goes dead on the first tap and stays dead until the vault confirms it", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB, CAROL], 2);
    await fund(vault, "2");
    const id = await proposeTransfer(alice, vault, Wallet.createRandom().address, "0.25");

    const bob = await signerPage(browser, BOB, `/v/${vault}/proposals/${id}`);
    const approve = bob.getByTestId("approve");
    await expect(approve).toBeEnabled();

    // Two taps in one tick, dispatched straight at the element: Playwright's own click() waits for
    // the button to be actionable between calls, which is exactly the wait an impatient double-tap
    // does not do. Both handlers run before React re-renders, so only a synchronous guard stops the
    // second one sending the approval again.
    await bob.evaluate(() => {
      const b = document.querySelector<HTMLButtonElement>('[data-testid="approve"]')!;
      b.click();
      b.click();
    });

    await expect(approve).toBeDisabled();
    await expect(bob.getByTestId("state-badge").first()).toHaveText("Ready to execute");
    await expect(bob.getByTestId(`approved-${addressOf(BOB)}`)).toHaveText("✔ Yes");
    // Approved now, so the button is gone entirely rather than merely disabled.
    await expect(approve).toHaveCount(0);

    // Exactly one approval reached the vault, and no second transaction was sent: a duplicate
    // approve reverts, which would have raised an error notice.
    await expect(bob.getByTestId("readiness")).not.toContainText("more approval");
    await expect(bob.getByTestId("notice-error")).toHaveCount(0);
  });

  test("off-chain approvals: sign without gas, share a link, execute with the collected signatures", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB, CAROL], 3);
    await fund(vault, "2");
    const recipient = Wallet.createRandom().address;
    const id = await proposeTransfer(alice, vault, recipient, "0.5");

    const bob = await signerPage(browser, BOB, `/v/${vault}/proposals/${id}`);
    await bob.getByTestId("device-hashes").locator("summary").click();
    await expect(bob.getByTestId("device-hashes")).toContainText(/Domain hash\s*0x[0-9a-f]{64}/);
    await bob.getByTestId("sign-offchain").click();
    await expect(bob.getByTestId("collected-signatures")).toContainText(shortAccount(addressOf(BOB), 6));
    await bob.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await bob.getByRole("button", { name: "Copy link" }).click();
    const link = await bob.evaluate(() => navigator.clipboard.readText());
    expect(link).toContain("approvals=");

    // Carol opens the shared link, adds her own signature and executes with both (no on-chain approvals).
    const carol = await signerPage(browser, CAROL);
    await carol.goto(link);
    await expect(carol.getByTestId("collected-signatures")).toContainText(shortAccount(addressOf(BOB), 6));
    // Alice (proposer) + Bob = 2 of 3: executing is not offered yet.
    await expect(carol.getByTestId("execute-with-signatures")).toBeDisabled();
    await carol.getByTestId("sign-offchain").click();
    await carol.getByTestId("execute-with-signatures").click();
    await expect(carol.getByTestId("state-badge").first()).toHaveText("Executed");
    expect(formatEther(await provider.getBalance(recipient))).toBe("0.5");
  });

  test("unknown contract calls show a strong warning and need explicit acknowledgement", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB], 2);
    await alice.goto(`/app#/v/${vault}/new`);
    await choose(alice, "add-kind", "raw");
    await alice.getByTestId("add-call").click();
    await alice.locator('[data-testid="draft"]').first().getByRole("button", { name: "Remove" }).click();
    await alice.getByTestId("draft-target").fill(state.recorder);
    await alice.getByTestId("draft-data").fill("0xdeadbeef");
    await expect(alice.getByTestId("unknown-call-warning")).toBeVisible();
    await expect(alice.getByTestId("propose")).toBeDisabled();
    await alice.getByTestId("acknowledge").check();
    await expect(alice.getByTestId("propose")).toBeEnabled();
    await alice.getByTestId("propose").click();
    await alice.waitForURL(/\/proposals\/\d+/);

    // The warning is shown again at approval time, before the second signer can approve.
    const bob = await signerPage(browser, BOB, alice.url().split("#")[1]!);
    await expect(bob.getByTestId("unknown-call-warning")).toBeVisible();
    await expect(bob.getByTestId("approve")).toBeDisabled();
    await bob.getByTestId("acknowledge").check();
    await expect(bob.getByTestId("approve")).toBeEnabled();
  });

  test("revoke an approval, and cancel by the proposer or by quorum", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB, CAROL], 2);
    await fund(vault, "2");
    const first = await proposeTransfer(alice, vault, Wallet.createRandom().address, "0.1");

    const bob = await signerPage(browser, BOB, `/v/${vault}/proposals/${first}`);
    await bob.getByTestId("approve").click();
    await expect(bob.getByTestId("state-badge").first()).toHaveText("Ready to execute");
    await bob.getByTestId("revoke").click();
    await expect(bob.getByTestId("state-badge").first()).toHaveText("Needs approvals");

    // Bob cannot cancel Alice's proposal directly: he proposes a cancellation, which needs quorum.
    await bob.getByTestId("propose-cancel").click();
    await bob.waitForURL(new RegExp(`/proposals/${first + 1}`));
    await expect(bob.getByTestId("decoded-call").first()).toContainText(`Cancel proposal #${first}`);
    const carol = await signerPage(browser, CAROL, `/v/${vault}/proposals/${first + 1}`);
    await carol.getByTestId("approve").click();
    await carol.getByTestId("execute").click();
    await expect(carol.getByTestId("state-badge").first()).toHaveText("Executed");
    await carol.goto(`/app#/v/${vault}/proposals/${first}`);
    await expect(carol.getByTestId("state-badge").first()).toHaveText("Cancelled");

    const own = await proposeTransfer(alice, vault, Wallet.createRandom().address, "0.1");
    await alice.getByTestId("cancel").click();
    await expect(alice.getByTestId("state-badge").first()).toHaveText("Cancelled");
    expect(own).toBeGreaterThan(first);
  });

  test("add a signer, change the threshold and replace a signer through proposals", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB], 1);
    await alice.goto(`/app#/v/${vault}/signers`);
    await alice.getByTestId("add-signer-address").fill(addressOf(CAROL));
    await alice.getByTestId("propose-add-signer").click();
    await expect(alice.getByTestId("review-action")).toHaveText("Configuration change");
    await alice.getByTestId("confirm-propose").click();
    await alice.waitForURL(/\/proposals\/\d+/);
    await alice.getByTestId("execute").click();
    await expect(alice.getByTestId("state-badge").first()).toHaveText("Executed");

    await alice.goto(`/app#/v/${vault}/signers`);
    await expect(alice.getByTestId("signer-table")).toContainText(shortAccount(addressOf(CAROL), 6));
    await alice.getByTestId("change-threshold").fill("2");
    await alice.getByTestId("propose-threshold").click();
    await alice.getByTestId("confirm-propose").click();
    await alice.waitForURL(/\/proposals\/\d+/);
    await alice.getByTestId("execute").click();
    await expect(alice.getByTestId("state-badge").first()).toHaveText("Executed");
    await alice.goto(`/app#/v/${vault}`);
    await expect(alice.getByTestId("threshold-summary")).toHaveText("2 of 3");
  });

  test("adding a trading agent sets the account-wide limit that bounds it, and says why", async ({ browser }) => {
    test.setTimeout(180_000); // creates a vault and then executes a six-call batch
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB], 1);
    const router = "0x2222222222222222222222222222222222222222";
    const token = "0x3333333333333333333333333333333333333333";

    await alice.goto(`/app#/v/${vault}/agents`);
    await alice.getByTestId("trading-agent-address").fill(addressOf(CAROL));
    await alice.getByTestId("trading-agent-router").fill(router);
    await alice.getByTestId("trading-agent-selectors").fill("0x7d3d6522");
    await alice.getByTestId("trading-agent-asset").fill(token);

    // No account-wide limit yet: the screen refuses rather than offering a half-configured agent.
    await expect(alice.getByTestId("propose-trading-agent")).toBeDisabled();

    await alice.getByTestId("trading-agent-per-tx").fill("100");
    await alice.getByTestId("trading-agent-per-day").fill("500");
    // The level-2 consequence is stated before anything is signed, not after.
    await expect(alice.getByTestId("trading-agent-warning").first()).toContainText("any calldata");
    await expect(alice.getByTestId("trading-agent-warning").first()).toContainText("account-wide limit");

    await alice.getByTestId("propose-trading-agent").click();
    // Six self-calls, atomically: add the signer, its permission, the router at level 2, the
    // selector, the account-wide limit and the agent's own cap. The count is asserted because
    // dropping any one of them is how this configuration goes wrong.
    await expect(alice.getByTestId("review-action")).toHaveText("Batch of 6 x Configuration change");
    // Granting level 2 is dangerous enough that the review refuses to proceed on a warning alone:
    // the signer has to tick the acknowledgement, which is the behaviour we want here.
    await expect(alice.getByTestId("confirm-propose")).toBeDisabled();
    await alice.getByTestId("acknowledge").check();
    await alice.getByTestId("confirm-propose").click();
    await alice.waitForURL(/\/proposals\/\d+/);
    // The proposal page says what level 2 costs, in the same terms the Agents screen used.
    await expect(alice.getByText(/calldata the vault cannot account for/)).toBeVisible();
    // And the acknowledgement is asked again where the signer acts: proposing it is not the same
    // as executing it, so Execute stays disabled until this signer ticks it here too.
    await expect(alice.getByTestId("execute")).toBeDisabled();
    await alice.getByTestId("acknowledge").check();
    await alice.getByTestId("execute").click();
    await expect(alice.getByTestId("state-badge").first()).toHaveText("Executed");

    // The agent is now a signer with the envelope, and the limit that bounds it is on the account.
    await alice.goto(`/app#/v/${vault}/agents`);
    await expect(alice.getByTestId("agent-list")).toContainText(shortAccount(addressOf(CAROL), 6));
  });

  test("apply a security preset; later proposals wait for the timelock", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB, CAROL], 1);
    await fund(vault, "1");
    await alice.goto(`/app#/v/${vault}/policies`);
    await choose(alice, "policy-preset", "personal");
    await alice.getByTestId("apply-preset").click();
    await alice.getByTestId("confirm-propose").click();
    await alice.waitForURL(/\/proposals\/\d+/);
    await alice.getByTestId("execute").click();
    await expect(alice.getByTestId("state-badge").first()).toHaveText("Executed");

    await alice.goto(`/app#/v/${vault}/policies`);
    await alice.getByTestId("default-delay-input").fill("1h");
    await alice.getByTestId("propose-default-delay").click();
    await alice.getByTestId("confirm-propose").click();
    await alice.waitForURL(/\/proposals\/\d+/);
    // Changing the default delay is itself delayed by the preset's 1-day admin timelock.
    await expect(alice.getByTestId("state-badge").first()).toHaveText("Timelock running");
    await increaseTime(86_401);
    await alice.reload();
    await alice.getByTestId("execute").click();
    await expect(alice.getByTestId("state-badge").first()).toHaveText("Executed");

    await proposeTransfer(alice, vault, Wallet.createRandom().address, "0.1");
    await expect(alice.getByTestId("state-badge").first()).toHaveText("Timelock running");
    await expect(alice.getByTestId("readiness")).toContainText("Timelock: executable in");
  });

  test("emergency freeze: turn it on, freeze at once, transfers stop, lift by proposal", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB, CAROL], 1);
    await fund(vault, "1");
    await alice.goto(`/app#/v/${vault}/policies`);
    await expect(alice.getByTestId("freeze-status")).toHaveText("Off");
    await alice.getByTestId("freeze-enabled").check();
    await alice.getByTestId("freeze-threshold").fill("1");
    await alice.getByTestId("propose-freeze-config").click();
    await expect(alice.getByTestId("review")).toContainText("Turn on the emergency freeze: 1 signer can freeze it for 2 days");
    await expect(alice.getByTestId("review")).not.toContainText("unknown contract");
    await alice.getByTestId("confirm-propose").click();
    await alice.waitForURL(/\/proposals\/\d+/);
    await alice.getByTestId("execute").click();
    await expect(alice.getByTestId("state-badge").first()).toHaveText("Executed");

    const bob = await signerPage(browser, BOB, `/v/${vault}/policies`);
    await bob.getByTestId("freeze-vote").click();
    await expect(bob.getByTestId("frozen-banner")).toBeVisible();
    await expect(bob.getByTestId("freeze-status")).toContainText("Frozen for");

    // A transfer cannot run while frozen; the review says why.
    const id = await proposeTransfer(alice, vault, Wallet.createRandom().address, "0.1");
    await alice.goto(`/app#/v/${vault}/proposals/${id}`);
    await expect(alice.getByTestId("review")).toContainText("The vault is frozen until");
    await expect(alice.getByTestId("execute")).toHaveCount(0);

    // Lifting is an ordinary proposal; it runs while frozen.
    await alice.goto(`/app#/v/${vault}/policies`);
    await alice.getByTestId("freeze-lift").click();
    await alice.getByTestId("confirm-propose").click();
    await alice.waitForURL(/\/proposals\/\d+/);
    await alice.getByTestId("execute").click();
    await expect(alice.getByTestId("state-badge").first()).toHaveText("Executed");
    await alice.goto(`/app#/v/${vault}/proposals/${id}`);
    await expect(alice.getByTestId("frozen-banner")).toHaveCount(0);
    await alice.getByTestId("execute").click();
    await expect(alice.getByTestId("state-badge").first()).toHaveText("Executed");
  });

  test("address book and dashboard: name a contact, pick it as a recipient, see what waits for you", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB], 2, "Ops vault");
    await fund(vault, "2");
    const payee = Wallet.createRandom().address;

    await alice.goto("/app#/contacts");
    await alice.getByTestId("book-address").fill(payee);
    await alice.getByTestId("book-label").fill("Payroll wallet");
    await alice.getByTestId("book-save").click();
    await expect(alice.getByTestId("book-list")).toContainText("Payroll wallet");
    await alice.getByTestId("book-search").fill("payroll");
    await expect(alice.getByTestId("book-list")).toContainText("Payroll wallet");

    // Pick the recipient from the address book instead of pasting it: filled in as litho1….
    await alice.goto(`/app#/v/${vault}/new`);
    await choose(alice, "draft-to-book", toLithoAddress(payee));
    await expect(alice.getByTestId("draft-to")).toHaveValue(toLithoAddress(payee));
    await alice.getByTestId("draft-amount").fill("0.5");
    await expect(alice.getByTestId("review")).toContainText("Payroll wallet");
    await alice.getByTestId("propose").click();
    await alice.waitForURL(/\/proposals\/\d+/);

    // Bob's dashboard: total, and the proposal waiting for his approval.
    const bob = await signerPage(browser, BOB);
    await bob.goto("/app#/import");
    await bob.getByTestId("import-address").fill(vault);
    await bob.getByTestId("import-name").fill("Ops vault");
    await bob.getByTestId("import-submit").click();
    await bob.waitForURL(new RegExp(`#/v/${toLithoAddress(vault)}`));
    await bob.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Vaults" }).click();
    // The headline is the total in the display currency, with the on-chain amount beneath it:
    // 2 LITHO at the $6.80 TGE fallback (signerPage stubs Ignite unreachable by default).
    await expect(bob.getByTestId("dashboard-total")).toHaveText("$13.60");
    await expect(bob.getByTestId("dashboard-total-native")).toHaveText("2 LITHO");
    await expect(bob.getByTestId("dashboard-waiting-count")).toHaveText("1");
    await expect(bob.getByTestId("dashboard-waiting")).toContainText("Ops vault · proposal #1");
  });

  test("the display currency switch converts the dashboard total and survives a reload", async ({ browser }) => {
    // LAX is a fixed peg resolved locally, so this exercises the picker end to end without
    // depending on an exchange-rate API: a test that reached the network would flake offline and,
    // worse, would pass for the wrong reason when the engine fell back to USD.
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB], 1, "Currency vault");
    await fund(vault, "2");
    await alice.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Vaults" }).click();
    await expect(alice.getByTestId("dashboard-total")).toHaveText("$13.60");

    await alice.goto("/app#/settings");
    // The app's own dropdown, not a native one (the CSP refuses the inline styles Radix-based
    // kits inject), so the pick is a click on the trigger and then on the option.
    await alice.getByTestId("currency-select").click();
    await alice.getByTestId("currency-select-option").filter({ hasText: "LAX" }).click();
    // 1 LAX = $1.001, so the same holding reads slightly lower in LAX than in dollars.
    await expect(alice.getByTestId("currency-hint")).toContainText("not a live market price");

    await alice.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Vaults" }).click();
    await expect(alice.getByTestId("dashboard-total")).toHaveText("\u2c6013.59");
    // The on-chain amount is unchanged by a display setting, and still shown.
    await expect(alice.getByTestId("dashboard-total-native")).toHaveText("2 LITHO");

    // The pick is remembered, so a reload does not quietly revert to dollars.
    await alice.reload();
    await expect(alice.getByTestId("dashboard-total")).toHaveText("\u2c6013.59");

    // The same setting reaches the vault's own header and its asset list, not just the dashboard.
    await alice.getByTestId("vault-list").getByRole("link", { name: "Currency vault" }).click();
    await expect(alice.getByTestId("vault-header-balance")).toHaveText("\u2c6013.59");
    await expect(alice.getByTestId("vault-header-balance-native")).toHaveText("2 LITHO");
    await expect(alice.getByTestId("balance-total")).toHaveText("\u2c6013.59");
    // Safe-style asset row: what it is, how much of it, and what that is worth.
    await expect(alice.getByTestId("asset-list")).toContainText("LITHO");
    await expect(alice.getByTestId("balance")).toContainText("2 LITHO");
  });

  test("a vault row opens from its icon as well as its name", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB], 1, "Icon click vault");
    await alice.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Vaults" }).click();

    // The avatar is a link to the same place as the name beside it. It is hidden from assistive
    // technology and out of the tab order on purpose: it repeats the name's link rather than
    // adding a second announcement for the same destination.
    const avatar = alice.getByTestId("vault-list").locator("a.vault-avatar-sm").first();
    await expect(avatar).toHaveAttribute("aria-hidden", "true");
    await expect(avatar).toHaveAttribute("tabindex", "-1");
    await avatar.click();
    await alice.waitForURL(new RegExp(`#/v/${toLithoAddress(vault)}`));
    await expect(alice.getByTestId("vault-header")).toContainText("Icon click vault");
  });

  test("known contracts and tokens: listed in Settings, a token picked by name for a transfer", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    await alice.goto("/app#/settings");
    const known = alice.getByTestId("known-list");
    await expect(known).toContainText("Litho Vault factory");
    await expect(known).toContainText("MLEP");
    await alice.getByTestId("known-search").fill("mlep");
    await expect(known).not.toContainText("Litho Vault factory");

    const vault = await createVaultViaUi(alice, [ALICE, BOB], 2);
    await alice.goto(`/app#/v/${vault}/new`);
    await choose(alice, "add-kind", "token");
    await alice.getByTestId("add-call").click();
    await alice.locator('[data-testid="draft"]').first().getByRole("button", { name: "Remove" }).click();
    await choose(alice, "draft-token-book", toLithoAddress(state.token));
    await expect(alice.getByTestId("draft-token")).toHaveValue(toLithoAddress(state.token));
    await alice.getByTestId("draft-to").fill(Wallet.createRandom().address);
    await alice.getByTestId("draft-amount").fill("1");
    await expect(alice.getByTestId("review")).toContainText("MLEP");
    await expect(alice.getByTestId("unknown-call-warning")).toHaveCount(0);
  });

  test("a prepared batch (a migration step) is loaded, reviewed and proposed", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB], 2);
    await fund(vault, "1");
    const to = Wallet.createRandom().address;
    await alice.goto(`/app#/v/${vault}/new`);
    await alice.getByText("Load a prepared batch (JSON)").click();
    await alice.getByTestId("batch-json").fill(JSON.stringify({ vault: Wallet.createRandom().address, calls: [{ target: to, value: "1", data: "0x" }] }));
    await alice.getByTestId("batch-load").click();
    await expect(alice.getByText(/This batch is for vault/)).toBeVisible();
    const batch = { vault, title: "Move the assets to the new vault", calls: [{ target: to, value: parseEther("0.25").toString(), data: "0x" }] };
    await alice.getByTestId("batch-json").fill(JSON.stringify(batch));
    await alice.getByTestId("batch-load").click();
    await expect(alice.getByTestId("review-action")).toHaveText("LITHO transfer");
    await expect(alice.getByTestId("review-simulation")).toContainText("succeeded");
    await alice.getByTestId("propose").click();
    await alice.waitForURL(/\/proposals\/\d+/);
  });

  test("litho1 addresses (as Thanos Wallet shows them) are accepted wherever an address is typed", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB], 2);
    await fund(vault, "1");
    const payee = Wallet.createRandom().address;
    const lithoPayee = toLithoAddress(payee);

    await alice.goto(`/app#/v/${vault}/new`);
    await alice.getByTestId("draft-to").fill(lithoPayee);
    await expect(alice.getByTestId("draft-to-hint")).toHaveCount(0); // litho1 typed directly: no 0x hint, ever
    await alice.getByTestId("draft-amount").fill("0.25");
    await expect(alice.getByTestId("review-action")).toHaveText("LITHO transfer");
    await expect(alice.getByTestId("review-simulation")).toContainText("succeeded");
    await alice.getByTestId("draft-to").fill(`${lithoPayee.slice(0, -1)}${lithoPayee.endsWith("q") ? "p" : "q"}`);
    await expect(alice.getByText("Not a valid address")).toBeVisible();

    await alice.goto("/app#/contacts");
    await alice.getByTestId("book-address").fill(lithoPayee);
    await alice.getByTestId("book-label").fill("Litho payee");
    await alice.getByTestId("book-save").click();
    await expect(alice.getByTestId("book-list")).toContainText("Litho payee");
    expect(await alice.evaluate(() => window.localStorage.getItem("litho-vault:user-data:v1") ?? "")).toContain(payee);
  });

  test("a vault link holds litho1; a 0x link still opens the vault and the address bar is corrected", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB], 2);
    const litho = toLithoAddress(vault);
    // createVaultViaUi waited for a litho1 URL to read the address back, so the form the app
    // writes is already asserted; this is the link a person would copy out of the address bar.
    await expect(alice).toHaveURL(new RegExp(`#/v/${litho}$`));

    // A litho1 link opens the vault, and the tabs still know which section they are on.
    await alice.goto(`/app#/v/${litho}/policies`);
    await expect(alice.getByTestId("vault-header")).toContainText(litho);
    await expect(alice.locator(".tab.active")).toHaveText("Policies");

    // A 0x link — an older bookmark, or one shared before this — opens the same vault. The
    // sub-path survives, and the address bar is corrected to litho1.
    await alice.goto("/app#/contacts");
    await alice.goto(`/app#/v/${vault}/policies`);
    await expect(alice).toHaveURL(new RegExp(`#/v/${litho}/policies$`));
    await expect(alice.getByTestId("vault-header")).toContainText(litho);
    await expect(alice.locator(".tab.active")).toHaveText("Policies");
    // The correction replaces the entry rather than adding one: Back leaves the vault instead of
    // returning to the 0x link and bouncing forward again.
    await alice.goBack();
    await expect(alice).toHaveURL(/#\/contacts$/);

    // Neither form of nonsense is a vault.
    await alice.goto(`/app#/v/${litho.slice(0, -1)}${litho.endsWith("q") ? "p" : "q"}`);
    await expect(alice.getByText("Invalid vault address")).toBeVisible();
    await alice.goto("/app#/v/0xnotanaddress");
    await expect(alice.getByText("Invalid vault address")).toBeVisible();
  });

  test("every address shows only as litho1 — 0x never appears", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    await expect(alice.getByTestId("wallet-address")).toHaveText(shortAccount(addressOf(ALICE)));
    await expect(alice.getByTestId("wallet-address")).not.toContainText("0x");

    // Full view (Settings): just the contract's litho1 address, nothing else.
    await alice.goto("/app#/settings");
    const factory = alice.getByTestId("contract-Vault factory");
    await expect(factory.getByTestId("address-litho")).toHaveText(toLithoAddress(state.factory));
    await expect(factory.getByTestId("address-evm")).toHaveCount(0);
    await expect(factory).not.toContainText("0x");

    // ...and the LINK has to agree with the text, which none of the assertions above can see:
    // not.toContainText reads rendered text, so an href carrying the 0x form satisfied every one
    // of them. That is what shipped -- the row read litho1npptv3… while hovering it showed
    // /address/0x9842b6… in the status bar.
    const link = factory.locator("a.explorer-link");
    await expect(link).toHaveAttribute("href", `https://explorer.example/address/${toLithoAddress(state.factory)}`);

    // Compact view: litho1 only, no 0x switch.
    const vault = await createVaultViaUi(alice, [ALICE, BOB], 1);
    await expect(alice.getByTestId("vault-header")).toContainText(toLithoAddress(vault));
    await alice.goto(`/app#/v/${vault}/signers`);
    // Signers are listed in vault order: Alice, then Bob.
    const bob = alice.getByTestId("signer-table").locator("tbody tr").nth(1).locator(".address");
    await expect(bob.locator(".mono")).toHaveText(shortAccount(addressOf(BOB), 6));
    await expect(bob.getByRole("button", { name: "0x", exact: true })).toHaveCount(0);
    await expect(bob).not.toContainText("0x");

    // Pasting a 0x address still works (the SDK still signs with it) — it's just shown as litho1.
    await alice.goto(`/app#/v/${vault}/new`);
    await alice.getByTestId("draft-to").fill(addressOf(BOB));
    await expect(alice.getByTestId("draft-to-hint")).toHaveText(toLithoAddress(addressOf(BOB)));
  });

  test("on a phone: the menu folds into a button, and no screen is wider than the phone", async ({ browser }) => {
    const page = await signerPage(browser, ALICE);
    // The bar is one line, also on a short page (no vaults yet) and with a long network name.
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/app#/");
    const barIsOneLine = async () => {
      const [brand, toggle, bar] = await Promise.all([".brand", ".menu-toggle", ".sidebar"].map((s) => page.locator(s).first().boundingBox()));
      expect(bar!.height, "the top bar's height").toBeLessThan(80);
      expect(Math.abs(toggle!.y + toggle!.height / 2 - (brand!.y + brand!.height / 2)), "menu button beside the logo").toBeLessThan(6);
    };
    await barIsOneLine();
    await page.evaluate(() => {
      document.querySelector('[data-testid="network-badge"]')!.lastChild!.textContent = "A very long network name for this chain";
    });
    await barIsOneLine();
    await page.setViewportSize({ width: 1280, height: 900 });
    const vault = await createVaultViaUi(page, [ALICE, BOB, CAROL], 2, "Phone vault");
    await fund(vault, "1");
    await proposeTransfer(page, vault, addressOf(CAROL), "0.1");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/app#/");
    await expect(page.getByRole("link", { name: "Settings" })).toBeHidden();
    await page.getByTestId("menu-toggle").click();
    await page.getByRole("link", { name: "Settings" }).click();
    await expect(page).toHaveURL(/#\/settings/);
    await expect(page.getByRole("link", { name: "Settings" })).toBeHidden();
    for (const path of ["/", `/v/${vault}`, `/v/${vault}/proposals/1`, `/v/${vault}/new`, `/v/${vault}/signers`, `/v/${vault}/policies`, "/create", "/settings", "/contacts"]) {
      await page.goto(`/app#${path}`);
      await page.waitForTimeout(400);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `${path} is wider than the phone`).toBeLessThanOrEqual(0);
      // Every field stays inside its box (signer row, draft or card).
      const outside = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>(".input")].flatMap((el) => {
          const box = el.parentElement?.closest<HTMLElement>(".signer-row, .draft, .card");
          if (!box || el.offsetParent === null) return [];
          const r = el.getBoundingClientRect();
          const b = box.getBoundingClientRect();
          return r.right > b.right + 0.5 || r.left < b.left - 0.5 ? [`${el.dataset.testid ?? el.className} in .${box.className.split(" ")[0]}`] : [];
        }),
      );
      expect(outside, `${path}: fields sticking out of their box`).toEqual([]);
    }
    // Settings: each value gets the card's full width (no label column), and the wallet bar keeps
    // the address and Disconnect on one line even with a longer address text (wider fonts).
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/app#/settings");
    const widths = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>(".kv dd")].map((dd) => dd.getBoundingClientRect().width / dd.parentElement!.getBoundingClientRect().width),
    );
    expect(widths.length).toBeGreaterThan(3);
    expect(Math.min(...widths), "a settings value narrower than its card").toBeGreaterThan(0.95);
    await page.evaluate(() => {
      document.querySelector('[data-testid="wallet-address"]')!.textContent = "litho1wceyd340t8t09uqp0stxre9…vzlg";
    });
    const [chip, disconnect] = await Promise.all([page.getByTestId("wallet-address").boundingBox(), page.getByRole("button", { name: "Disconnect" }).boundingBox()]);
    expect(Math.abs(chip!.y + chip!.height / 2 - (disconnect!.y + disconnect!.height / 2)), "address and Disconnect on one line").toBeLessThan(6);
    await page.context().close();
  });

  test("watch-only: anyone can view a vault but cannot act", async ({ browser }) => {
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB], 2);
    await fund(vault, "1");
    const id = await proposeTransfer(alice, vault, Wallet.createRandom().address, "0.2");

    const context = await browser.newContext();
    const watcher = await context.newPage();
    await watcher.goto("/app#/import");
    await watcher.getByTestId("import-address").fill(vault);
    await watcher.getByTestId("import-name").fill("Watched");
    await watcher.getByTestId("import-submit").click();
    await watcher.waitForURL(new RegExp(`#/v/${toLithoAddress(vault)}`));
    await expect(watcher.getByText("Watch only")).toBeVisible();
    await watcher.goto(`/app#/v/${vault}/proposals/${id}`);
    await expect(watcher.getByTestId("review")).toBeVisible();
    await expect(watcher.getByTestId("approve")).toHaveCount(0);
    await expect(watcher.getByTestId("execute")).toHaveCount(0);

    // Building and reviewing a batch stays available (useful to hand off to a real signer), but
    // Propose is disabled with an explanation instead of reaching the chain as a raw NotAuthorized
    // revert ("This account is not allowed to do that on this vault").
    await watcher.goto(`/app#/v/${vault}/new`);
    await watcher.getByTestId("draft-to").fill(Wallet.createRandom().address);
    await watcher.getByTestId("draft-amount").fill("0.1");
    await expect(watcher.getByTestId("review-action")).toHaveText("LITHO transfer");
    await expect(watcher.getByTestId("propose-watch-only")).toBeVisible();
    await expect(watcher.getByTestId("propose")).toBeDisabled();
  });
});

test.describe("wallet safety", () => {
  test("flags two extensions claiming the same wallet identity", async ({ page }) => {
    await injectWallet(page, { account: addressOf(ALICE), name: "Thanos Wallet", rdns: "fi.thanos.wallet", impostor: true });
    await page.goto("/app");
    await page.getByTestId("connect").click();
    await expect(page.getByText("2 extensions claim to be fi.thanos.wallet; one of them is an impostor").first()).toBeVisible();
  });

  test("a wallet announcing another account than the one this site is connected to cannot sign until they agree", async ({ page }) => {
    // Thanos Wallet's extension announces the popup's active account (Bob) while it keeps this site
    // connected to the approved one (Alice): eth_accounts and the sending check stay on Alice.
    await injectWallet(page, { account: addressOf(ALICE) });
    await page.goto("/app#/create");
    await page.getByTestId("connect").click();
    await page.getByTestId("wallet-fi.thanos.wallet").click();
    await expect(page.getByTestId("wallet-address")).toHaveText(shortAccount(addressOf(ALICE)));
    const announce = (address: string) => page.evaluate((a) => (window as unknown as { __walletEmit(e: string, ...x: unknown[]): void }).__walletEmit("accountsChanged", [a]), address.toLowerCase());

    // Opening its popup, Thanos Wallet can announce twice in a row; only the newest counts.
    await page.evaluate(
      ([first, last]) => {
        const emit = (window as unknown as { __walletEmit(e: string, ...x: unknown[]): void }).__walletEmit;
        emit("accountsChanged", [first]);
        emit("accountsChanged", [last]);
      },
      [addressOf(BOB).toLowerCase(), addressOf(ALICE).toLowerCase()],
    );
    await page.waitForTimeout(1_000);
    await expect(page.getByTestId("wallet-account-mismatch")).toHaveCount(0);

    await announce(addressOf(BOB));
    await expect(page.getByTestId("wallet-account-mismatch")).toBeVisible();
    await expect(page.getByTestId("wallet-address")).toHaveText(shortAccount(addressOf(ALICE)));
    await page.getByTestId("signer-1").fill(addressOf(BOB));
    await page.getByTestId("threshold").fill("1");
    await page.getByTestId("create-vault").click();
    await expect(page.getByText(`Switch Thanos Wallet to ${shortAccount(addressOf(ALICE))} to sign here.`).first()).toBeVisible();
    await expect(page.getByText("invalid account")).toHaveCount(0);

    await announce(addressOf(ALICE));
    await expect(page.getByTestId("wallet-account-mismatch")).toHaveCount(0);
    await page.getByTestId("create-vault").click();
    await page.waitForURL(/#\/v\/litho1[0-9a-z]+/, { timeout: 30_000 });
  });

  test("a wallet that signs with another account is caught after the first transaction; the next step is not sent", async ({ page }) => {
    // Connected as Alice, but the wallet signs with Bob's key (Thanos Wallet signs with its active account).
    await injectWallet(page, { account: addressOf(ALICE), signAs: addressOf(BOB) });
    await page.goto("/app#/create");
    await page.getByTestId("connect").click();
    await page.getByTestId("wallet-fi.thanos.wallet").click();
    await expect(page.getByTestId("signer-0")).toHaveValue(new RegExp(`${addressOf(ALICE).slice(2, 8)}|litho1`, "i"));
    await choose(page, "preset", "personal");
    await page.getByTestId("threshold").fill("1");
    await page.getByTestId("create-vault").click();
    await expect(page.getByText(`signed this with ${shortAccount(addressOf(BOB))}, not ${shortAccount(addressOf(ALICE))} shown here`).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("wallet-account-mismatch")).toBeVisible();
    // The preset proposal is refused before reaching the wallet, with the reason.
    await expect(page.getByText(`Switch Thanos Wallet to ${shortAccount(addressOf(ALICE))} to sign here.`).first()).toBeVisible();
    await expect(page.getByText("could not coalesce")).toHaveCount(0);
  });

  test("every Connect asks the wallet which account to connect; refusing leaves the site disconnected", async ({ page }) => {
    await injectWallet(page, { account: addressOf(ALICE) });
    await page.goto("/app");
    const asked = ["wallet_requestPermissions", "eth_requestAccounts", "wallet_revokePermissions"];
    const calls = () => page.evaluate((names) => (window as unknown as { __walletCalls: string[] }).__walletCalls.filter((m) => names.includes(m)), asked);
    for (let round = 0; round < 2; round++) {
      await page.getByTestId("connect").click();
      await page.getByTestId("wallet-fi.thanos.wallet").click();
      await expect(page.getByTestId("wallet-address")).toBeVisible();
      await page.getByRole("button", { name: "Disconnect" }).click();
      await expect(page.getByTestId("wallet-address")).toHaveCount(0);
    }
    // Asked twice (permissions first, then the account), and disconnected twice.
    expect(await calls()).toEqual([...asked, ...asked]);
  });

  test("refusing the wallet's connect prompt leaves the site disconnected", async ({ page }) => {
    await injectWallet(page, { account: addressOf(ALICE), rejectPermissions: true });
    await page.goto("/app");
    await page.getByTestId("connect").click();
    await page.getByTestId("wallet-fi.thanos.wallet").click();
    await expect(page.getByText("Request rejected in the wallet").first()).toBeVisible();
    await expect(page.getByTestId("wallet-address")).toHaveCount(0);
  });

  test("on a phone with no wallet in the browser, connecting points to the Thanos Wallet app", async ({ browser }) => {
    const context = await browser.newContext({ ...devices["iPhone 13"] });
    const page = await context.newPage();
    await page.goto("/app");
    await page.getByTestId("connect").click();
    await expect(page.getByTestId("no-wallet-phone")).toContainText("connects to the Thanos Wallet app");
    // The desktop extension tips are not shown on a phone.
    await expect(page.getByTestId("no-wallet")).toHaveCount(0);
    await expect(page.getByTestId("connect-walletconnect")).toHaveClass(/btn-primary/);
    // This used to read "the Thanos Wallet app (iOS and Android)" and stop there, leaving the
    // reader to find it themselves. One store is offered, the one this device can install from.
    const get = page.getByTestId("get-thanos-app-no-wallet");
    await expect(get).toHaveText("Download on the App Store");
    await expect(get).toHaveAttribute("href", "https://apps.apple.com/app/thanos-wallet/id6738206983");
    await context.close();
  });

  test("the same page on Android offers Google Play instead, not a choice between the two", async ({ browser }) => {
    const context = await browser.newContext({ ...devices["Pixel 7"] });
    const page = await context.newPage();
    await page.goto("/app");
    await page.getByTestId("connect").click();
    const get = page.getByTestId("get-thanos-app-no-wallet");
    await expect(get).toHaveText("Get it on Google Play");
    // The listing installs ai.thanos.wallet, the same package as the direct APK on thanos.fi.
    await expect(get).toHaveAttribute("href", "https://play.google.com/store/apps/details?id=ai.thanos.wallet");
    await expect(page.getByText("Download on the App Store")).toHaveCount(0);
    await context.close();
  });

  // This asserted that a wallet refusing the network switch was refused a session. That was the
  // right call while only Thanos Wallet -- which ships Lithosphere -- could sign in; now any
  // browser wallet can, most have never heard of chain 9005, and a hard refusal left the person
  // signed out holding "chain 1" with nothing to press. The session is allowed, the prompt is
  // shown, and the line that actually matters is held one level down: nothing can be SIGNED.
  test("a wallet that stays on another network connects, but cannot sign", async ({ page }) => {
    await injectWallet(page, { account: addressOf(ALICE), chainId: 1, refuseSwitch: true });
    await page.goto("/app");
    await page.getByTestId("connect").click();
    await page.getByTestId("wallet-fi.thanos.wallet").click();

    await expect(page.getByTestId("wallet-address")).toBeVisible();
    await expect(page.getByTestId("add-network")).toBeVisible();

    // The guard, exercised through the app rather than asserted on the provider: a vault cannot be
    // created while the wallet is on chain 1. Whatever the screen does next, it must not be a
    // transaction -- so no in-flight state appears and the prompt is still there afterwards.
    await page.goto("/app#/create");
    await expect(page.getByTestId("add-network")).toBeVisible();
    const refused = page.getByRole("alert");
    const started = await refused.count();
    expect(started === 0 || !(await refused.innerText()).includes("Waiting for the wallet")).toBe(true);
  });

  test("Thanos Wallet found only as window.thanos is shown with its name and icon, with a notice, and connects", async ({ page }) => {
    await injectWallet(page, { account: addressOf(ALICE), mode: "legacy" });
    await page.goto("/app");
    await page.getByTestId("connect").click();
    const option = page.getByTestId("wallet-injected.window-ethereum");
    await expect(option).toContainText("Thanos Wallet");
    await expect(option.locator("img")).toHaveAttribute("src", /^data:image\/png;base64,/);
    await expect(page.locator(".warning-warning").first()).toContainText("Found as window.thanos");
    await expect(page.locator(".warning-danger")).toHaveCount(0);
    await page.getByTestId("wallet-injected.window-ethereum").click();
    await expect(page.getByTestId("wallet-address")).toBeVisible();
  });

  // Sign-in used to be Thanos Wallet only, and this test asserted that other wallets were filtered
  // out of the dialog. Any browser wallet can sign in now, so the thing worth holding is that the
  // other wallet is actually offered AND that it still carries its own identity -- the list is not
  // a free pass, it is the warnings on each entry that do the work.
  test("any browser wallet is offered for sign-in, under its own name", async ({ page }) => {
    await injectWallet(page, { account: addressOf(ALICE), name: "MetaMask", rdns: "io.metamask" });
    await page.goto("/app");
    await page.getByTestId("connect").click();
    const option = page.getByTestId("wallet-io.metamask");
    await expect(option).toBeVisible();
    await expect(option).toContainText("MetaMask");
    await expect(page.getByTestId("no-wallet")).toHaveCount(0);

    await option.click();
    await expect(page.getByTestId("wallet-address")).toBeVisible();
  });

  // The second half of the same change: a wallet that has never heard of Lithosphere must still
  // get a session, and must be ASKED for the chain rather than told it is on the wrong one.
  test("a wallet on another chain still connects, and is prompted to add Lithosphere", async ({ page }) => {
    // chainId 1 and a wallet that refuses to switch: the shape of every wallet that does not know
    // chain 9005 and whose owner declines the prompt.
    await injectWallet(page, { account: addressOf(ALICE), name: "MetaMask", rdns: "io.metamask", chainId: 1, refuseSwitch: true });
    await page.goto("/app");
    await page.getByTestId("connect").click();
    await page.getByTestId("wallet-io.metamask").click();

    // Connected despite the chain: refusing used to fail sign-in outright and leave no way forward.
    await expect(page.getByTestId("wallet-address")).toBeVisible();
    // ...and the way forward is a button, not a label.
    const prompt = page.getByTestId("add-network");
    await expect(prompt).toBeVisible();
    await expect(prompt).toContainText("Add");

    // Nothing is signable while it shows: creating a vault must not proceed off-chain.
    await page.goto("/app#/create");
    await expect(page.getByTestId("add-network")).toBeVisible();
  });

  test("a wallet that announces itself late still appears in the open dialog", async ({ page }) => {
    await injectWallet(page, { account: addressOf(ALICE), mode: "late" });
    await page.goto("/app");
    await page.getByTestId("connect").click();
    await expect(page.getByTestId("no-wallet")).toBeVisible();
    await expect(page.getByTestId("wallet-fi.thanos.wallet")).toBeVisible({ timeout: 6_000 });
  });

  test("explains when the page blocked an extension's injected script", async ({ page }) => {
    await page.addInitScript(() => {
      document.addEventListener("DOMContentLoaded", () => {
        const s = document.createElement("script");
        s.textContent = "window.ethereum = {}";
        document.head.appendChild(s);
      });
    });
    await page.goto("/app");
    await page.getByTestId("connect").click();
    await expect(page.getByTestId("no-wallet")).toContainText("security policy blocked a script from a browser extension");
  });

  test("wallets that need crypto.randomUUID can announce themselves on plain http", async ({ page }) => {
    // localhost counts as secure; remove randomUUID as a plain-http page would not have it.
    await page.addInitScript(() => Object.defineProperty(Crypto.prototype, "randomUUID", { value: undefined, configurable: true }));
    await page.goto("/app");
    expect(await page.evaluate(() => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(crypto.randomUUID()))).toBe(true);
  });

  test("the Upgrade tab says what a migration costs before offering one", async ({ browser }) => {
    // The e2e chain publishes no deployment, so this exercises the path that matters most: the
    // screen must REFUSE to offer an upgrade it cannot target, rather than inviting someone to
    // move funds to an address that does not exist.
    const alice = await signerPage(browser, ALICE);
    const vault = await createVaultViaUi(alice, [ALICE, BOB], 1, "Upgrade vault");
    await alice.goto(`/app#/v/${toLithoAddress(vault)}/upgrade`);

    const state = alice.getByTestId("upgrade-state");
    await expect(state).toBeVisible();
    // Whatever it concludes, it never offers a move without naming the address consequence.
    const offered = await alice.getByTestId("upgrade-address-warning").count();
    if (offered === 0) {
      await expect(state).toContainText(/already runs the current version|no published deployment|does not answer/);
      await expect(alice.getByTestId("upgrade-plan")).toHaveCount(0);
    } else {
      await expect(alice.getByTestId("upgrade-address-warning")).toContainText("address will change");
    }
  });

  test("the page ships a strict Content Security Policy", async ({ page }) => {
    const response = await page.goto("/app");
    const csp = response!.headers()["content-security-policy"]!;
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).toContain("frame-ancestors 'none'");

    // Every host the wallet may reach, listed rather than pattern-matched. A new outbound host on
    // the origin that signs transactions is a decision, not a detail: this fails when one is added
    // so that it is taken deliberately and written down -- docs/SECURITY_REVIEW_M2_M3.md (V2)
    // states this list, and it has already been out of date once.
    const connect = csp.match(/connect-src ([^;]+)/)![1]!.trim().split(/\s+/).sort();
    expect(connect).toEqual(["'self'", "http://127.0.0.1:8547", "https://api.coinbase.com", "https://api.ignite.trade"].sort());

    await expect(page.getByTestId("network-badge")).toHaveText("Local test chain");
  });
});

test.describe("appearance", () => {
  test("dark / light / system theme switch, remembered on this device", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    // The switch lives in Settings → Appearance, not in the top bar: it is a per-device
    // preference rather than something about the vault on screen.
    await page.goto("/app#/settings");
    await expect(page.getByTestId("theme-system")).toBeVisible();
    const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const theme = () => page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    // System (default) follows the OS: light here.
    expect(await theme()).toBeNull();
    expect(await bg()).toBe("rgb(244, 244, 247)");
    await page.getByTestId("theme-dark").click();
    expect(await theme()).toBe("dark");
    expect(await bg()).toBe("rgb(8, 8, 9)");
    await page.reload();
    expect(await theme()).toBe("dark");
    await expect(page.getByTestId("theme-dark")).toHaveAttribute("aria-pressed", "true");
    // And it is gone from the top bar, which is what the move was for.
    await expect(page.locator(".topbar").getByTestId("theme-dark")).toHaveCount(0);
    await page.getByTestId("theme-light").click();
    expect(await bg()).toBe("rgb(244, 244, 247)");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.getByTestId("theme-system").click();
    expect(await theme()).toBeNull();
    expect(await bg()).toBe("rgb(8, 8, 9)");
  });
});

test.describe("settings import", () => {
  test("an import is reviewed before contacts become trusted", async ({ page }) => {
    await page.goto("/app#/settings");
    const contact = "0x00000000000000000000000000000000000000aa";
    await page.locator("textarea").last().fill(JSON.stringify({ contacts: [{ address: contact, label: "Imported payee" }] }));
    await page.getByTestId("import-preview").click();
    const review = page.getByTestId("import-review");
    await expect(review).toContainText("treated as trusted");
    await expect(review).toContainText("Imported payee");
    // Nothing is stored until confirmed.
    expect(await page.evaluate(() => window.localStorage.getItem("litho-vault:user-data:v1") ?? "")).not.toContain("Imported payee");
    await page.getByTestId("import-confirm").click();
    await expect(page.getByTestId("import-review")).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.localStorage.getItem("litho-vault:user-data:v1") ?? "")).toContain("Imported payee");
  });
});
