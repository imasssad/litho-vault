import { expect, test } from "@playwright/test";
import { parseUnits } from "ethers";
import { createVaultViaUi, fund, mintToken, signerPage, stubPrices } from "./fixtures";

/**
 * The ERC-20 balance row.
 *
 * Why this file exists. Lithosphere carries two kinds of LEP100 — the native Lithic ones, read
 * through the gateway, and ordinary ERC-20s like WLITHO. The app read only the first. A vault
 * holding an ERC-20 from this release's own verified list showed no sign of it: not in the asset
 * list, not in the headline total, not in the vault header. The balance was simply absent, which
 * on a treasury screen is indistinguishable from not holding it.
 *
 * MLEP is the e2e chain's real deployed ERC-20. The other listed symbols are label-only entries
 * pointing at addresses with no contract, which is what makes the second assertion here worth
 * writing: a read that cannot be answered must drop the row, never render a zero.
 */

test("an ERC-20 the vault holds is shown, and an address with no contract is not", async ({ browser }) => {
  const alice = await signerPage(browser, 1);
  await stubPrices(alice, { lax: 2 });
  const vault = await createVaultViaUi(alice, [1, 2], 2, "Token treasury");
  await fund(vault, "5");
  await mintToken(vault, parseUnits("42.5", 18));

  await alice.goto(`/app#/v/${vault}`);
  await alice.reload();

  const rows = alice.getByTestId("erc20-asset-row");
  // Exactly one: MLEP is the only listed ERC-20 with a contract behind it. The dozen label-only
  // entries beside it sit at addresses holding no code and are left out — and this count is the
  // assertion that caught the reason the check has to be eth_getCode rather than a failed decode.
  // Three of those placeholder addresses are 0x…01, 0x…02 and 0x…03, which on any EVM chain are
  // the ecrecover, sha256 and ripemd160 precompiles. They answer balanceOf with 32 valid bytes,
  // so the decode succeeds and the app drew three vast balances for tokens that do not exist.
  await expect(rows).toHaveCount(1);
  await expect(alice.getByTestId("erc20-balance")).toContainText("42.5");
  await expect(alice.getByTestId("erc20-balance")).toContainText("MLEP");

  // No venue quotes MLEP, so the second line says so instead of showing a zero — the same rule
  // the Lithic row follows, and the reason "No price feed" exists as a distinct state.
  await expect(alice.getByTestId("erc20-no-price")).toHaveCount(1);
  await expect(rows).not.toContainText(/(^|[^.\d])0\.00(?!\d)/);

  // The row carries no "Lithic" badge: it is an ordinary ERC-20, and saying otherwise would tell
  // a signer the gateway rules apply to a transfer that they do not.
  await expect(rows).not.toContainText("Lithic");

  // 5 LITHO at the $6.80 TGE fallback. MLEP is unpriced, so it must add nothing to the headline
  // rather than being counted at zero or silently dropping the rest.
  await expect(alice.getByTestId("balance-total")).toHaveText("$34.00");
  await expect(alice.getByTestId("vault-header-balance")).toHaveText("$34.00");

  await alice.close();
});

test("a vault holding no ERC-20 draws no row for one", async ({ browser }) => {
  const alice = await signerPage(browser, 1);
  await stubPrices(alice, { lax: 2 });
  const vault = await createVaultViaUi(alice, [1, 2], 2, "Empty of tokens");
  await fund(vault, "5");

  await alice.goto(`/app#/v/${vault}`);
  await alice.reload();

  // A zero ERC-20 balance is a row about nothing. The Lithic rows differ on purpose: one at zero
  // tells a signer the vault CAN hold that token, which matters for an asset whose transfers need
  // the gateway. Nothing is claimed about the ERC-20 the chain does carry.
  await expect(alice.getByTestId("erc20-asset-row")).toHaveCount(0);
  await expect(alice.getByTestId("balance-total")).toHaveText("$34.00");

  await alice.close();
});
