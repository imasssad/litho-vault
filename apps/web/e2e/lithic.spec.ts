import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { Contract, JsonRpcProvider, Wallet, parseUnits } from "ethers";
import { createVaultViaUi, fund, signerPage, stubPrices } from "./fixtures";

/**
 * The Lithic balance row, rendered by the app against a gateway.
 *
 * Why this file exists. A Lithic token has no EVM code — the app reads it by
 * eth_call-ing the gateway precompile at 0x…f000 — and no local chain has that
 * precompile. So every Lithic row was invisible to the browser tests, and the
 * row shipped with its TYPE CAPTION sitting in the slot every other row uses
 * for a fiat value: the column read "€0.00" above "Lithic (LithoVM)". Unit
 * tests could not catch it; they test the codec, not the card.
 *
 * global-setup plants a mock gateway's runtime code at the real address, so
 * nothing here stubs the browser: the app runs its ordinary read path.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const state = JSON.parse(readFileSync(path.join(here, ".state.json"), "utf8")) as {
  rpcUrl: string;
  lithicGateway: string;
  lax: string;
};
const MNEMONIC = "test test test test test test test test test test test junk";

/** Credit a Lithic balance to `holder`, through the gateway's own storage. */
async function creditLax(holder: string, amount: string) {
  const provider = new JsonRpcProvider(state.rpcUrl, undefined, { staticNetwork: true, cacheTimeout: -1 });
  try {
    const gateway = new Contract(
      state.lithicGateway,
      ["function setBalance(address,address,uint256) external"],
      Wallet.fromPhrase(MNEMONIC).connect(provider),
    );
    await (await gateway.getFunction("setBalance")(state.lax, holder, parseUnits(amount, 18))).wait();
  } finally {
    provider.destroy();
  }
}

test("a Lithic holding is shown as a balance, not as a priced asset worth nothing", async ({ browser }) => {
  const alice = await signerPage(browser, 1);
  // A venue that quotes, at a price far enough from the 1.001 peg that falling back to the peg
  // could never be mistaken for this.
  await stubPrices(alice, { lax: 2 });
  const vault = await createVaultViaUi(alice, [1, 2], 2, "Lithic treasury");
  await fund(vault, "5");
  await creditLax(vault, "250.5");

  await alice.goto(`/app#/v/${vault}`);
  await alice.reload();

  const row = alice.getByTestId("lithic-asset-row");
  await expect(row).toHaveCount(1);

  // The balance came back through the gateway, decoded from a real LVAL envelope.
  await expect(alice.getByTestId("lithic-balance")).toContainText("250.5");
  await expect(alice.getByTestId("lithic-balance")).toContainText("LAX");

  // The defect this test was written for: the second line of the row must be a
  // statement about price, not the token's type. "Lithic" belongs beside the
  // name, where it cannot be read as a value.
  await expect(row).not.toContainText("Lithic (LithoVM)");
  await expect(row.getByText("Lithic", { exact: true })).toBeVisible();

  // LAX is priced from Ignite now, and the venue answers $2.00 for this run, so the second line
  // of the row carries that valuation rather than "No price feed" or a bare zero. Asserted as an
  // exact figure: this used to accept either outcome depending on whether the runner could reach
  // the real venue, which meant it asserted nothing about pricing at all.
  await expect(alice.getByTestId("lithic-value")).toHaveText("$501.00");
  await expect(alice.getByTestId("lithic-no-price")).toHaveCount(0);
  await expect(row).not.toContainText(/(^|[^.\d])0\.00(?!\d)/);

  // 5 LITHO at the $6.80 TGE fallback plus 250.5 LAX at $2.00. The headline has to carry both,
  // and the vault header above it has to agree: they were separate arithmetic and showed one
  // figure at the top of the page and another immediately below it.
  await expect(alice.getByTestId("balance-total")).toHaveText("$535.00");
  await expect(alice.getByTestId("vault-header-balance")).toHaveText("$535.00");

  // Nothing is excluded from that total, so the note saying something is must stay away.
  await expect(alice.getByTestId("lithic-excluded-note")).toHaveCount(0);

  // The unbounded-balances warning is the one piece of safety text here: no
  // asset limit and no agent cap can bound a Lithic balance, because the
  // gateway refuses STATICCALL and the balance cannot be measured in-transaction.
  await expect(alice.getByTestId("lithic-unbounded-note")).toContainText("signer quorum");

  await alice.close();
});

test("a vault with no Lithic balance still carries the warning, and claims no total it cannot price", async ({ browser }) => {
  const alice = await signerPage(browser, 1);
  const vault = await createVaultViaUi(alice, [1, 2], 2, "Empty of LAX");
  await alice.goto(`/app#/v/${vault}`);
  await alice.reload();

  // The row shows at zero, as the LITHO row does.
  await expect(alice.getByTestId("lithic-asset-row")).toHaveCount(1);
  // The warning describes what the vault CAN hold, so it does not wait for a balance.
  await expect(alice.getByTestId("lithic-unbounded-note")).toBeVisible();
  // ...but there is nothing being excluded from the total yet, so that note stays away.
  await expect(alice.getByTestId("lithic-excluded-note")).toHaveCount(0);

  await alice.close();
});

test("an unreachable venue prices LAX at the peg and says the total excludes nothing", async ({ browser }) => {
  // The guarantee the peg exists for: Ignite down must not leave a holding unvalued, and must not
  // leave the headline quietly short of a quarter of what the vault holds. signerPage's default
  // stub refuses the connection, which is what the app sees when the venue is unreachable.
  const alice = await signerPage(browser, 1);
  const vault = await createVaultViaUi(alice, [1, 2], 2, "Peg treasury");
  await fund(vault, "5");
  await creditLax(vault, "250.5");

  await alice.goto(`/app#/v/${vault}`);
  await alice.reload();

  // 250.5 LAX at the 1.001 peg, and 5 LITHO at the $6.80 TGE price on top of it.
  await expect(alice.getByTestId("lithic-value")).toHaveText("$250.75");
  await expect(alice.getByTestId("balance-total")).toHaveText("$284.75");
  await expect(alice.getByTestId("vault-header-balance")).toHaveText("$284.75");
  // It IS priced, at the peg, so neither the no-feed line nor the excluded note belongs here.
  await expect(alice.getByTestId("lithic-no-price")).toHaveCount(0);
  await expect(alice.getByTestId("lithic-excluded-note")).toHaveCount(0);

  await alice.close();
});

test("LITHO is priced from Ignite, not from the old hardcoded rate", async ({ browser }) => {
  // The defect: LITHO was a constant 8.82 while the market had it at 6.8054, so every treasury
  // figure in the app -- the dashboard, the vault header, the balance card -- ran about 30% high.
  // A quoted venue has to move all of them, so this prices LITHO at a figure that is neither the
  // old constant nor the TGE fallback, and checks the number actually follows it.
  const alice = await signerPage(browser, 1);
  await stubPrices(alice, { litho: 10 });
  const vault = await createVaultViaUi(alice, [1, 2], 2, "Priced treasury");
  await fund(vault, "3");

  await alice.goto(`/app#/v/${vault}`);
  await alice.reload();

  // 3 LITHO at $10.00. At the old constant this read $26.46, at the fallback $20.40.
  await expect(alice.getByTestId("balance-total")).toHaveText("$30.00");
  await expect(alice.getByTestId("vault-header-balance")).toHaveText("$30.00");

  // ...and the basis line has to say it is a market now, not "a configured rate".
  await expect(alice.getByTestId("balance-total")).toHaveAttribute("title", /from the last trade on|from the resting book on/);

  await alice.close();
});
