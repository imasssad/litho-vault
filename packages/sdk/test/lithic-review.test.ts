import { describe, expect, it } from "vitest";
import {
  LAX_MAINNET,
  LITHIC_GATEWAY,
  Registry,
  decodeCall,
  encodeLval,
  gatewayCallData,
  lithicSelector,
  callBuilders,
} from "../src";
import { createVault, keys, provider, randomWallet } from "./helpers";

/**
 * What a signer sees when a proposal moves a native LithoVM (Lithic) token.
 *
 * Before this, every such call read as an opaque call to `0x…f000` — and worse, because the
 * gateway has no EVM code, the decoder told the signer the calldata "does nothing". Approving a
 * transfer of the vault's whole LAX balance looked like approving a no-op.
 */
function registry(withLax = true) {
  const r = new Registry(provider);
  return withLax
    ? r.addToken({ address: LAX_MAINNET, kind: "lithic-ft", symbol: "LAX", name: "LAX", decimals: 18 })
    : r;
}

describe("Lithic calls in the review", () => {
  it("shows a Lithic transfer as an amount and a recipient, not an opaque gateway call", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const to = randomWallet().address;
    const call = callBuilders.lithicTransfer(LAX_MAINNET, to, 25n * 10n ** 18n);
    const decoded = await decodeCall(call, 0, { vault: vault.address, registry: registry() });

    expect(decoded.kind).toBe("lithic-transfer");
    expect(decoded.decoded).toBe(true);
    expect(decoded.summary).toMatch(/^Send 25(\.0)? LAX to litho1/);
    expect(decoded.amount).toBe(25n * 10n ** 18n);
    expect(decoded.recipient).toBe(to);
    expect(decoded.targetLabel?.label).toBe("LithoVM gateway");
    // The gateway has no EVM code, and the old generic path would have said so.
    expect(decoded.warnings.map((w) => w.code)).not.toContain("data-to-eoa");
  });

  it("warns that no asset limit or agent cap can bound a Lithic token", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const call = callBuilders.lithicTransfer(LAX_MAINNET, randomWallet().address, 1n);
    const decoded = await decodeCall(call, 0, { vault: vault.address, registry: registry() });

    const unbounded = decoded.warnings.find((w) => w.code === "lithic-unbounded");
    expect(unbounded).toBeDefined();
    // The reason is the gateway's refusal of STATICCALL, which the vault's balance snapshot uses.
    expect(unbounded!.message).toMatch(/static call/i);
    expect(unbounded!.message).toMatch(/quorum|timelock|freeze/i);
  });

  it("treats a Lithic allowance as a danger that needs acknowledgement", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const spender = randomWallet().address;
    const data = gatewayCallData(LAX_MAINNET, "approve(address,u256)", [
      { type: "address", value: spender },
      { type: "u256", value: 10n ** 20n },
    ]);
    const decoded = await decodeCall({ target: LITHIC_GATEWAY, value: 0n, data }, 0, { vault: vault.address, registry: registry() });

    expect(decoded.kind).toBe("lithic-approval");
    expect(decoded.summary).toContain("Allow");
    const warning = decoded.warnings.find((w) => w.code === "lithic-approval");
    expect(warning?.level).toBe("danger");
    expect(warning!.message).toMatch(/no permit or expiry|stands until/i);
  });

  it("refuses to name a function whose 32-byte selector it does not know", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    // A real Lithic selector, for a function this build has never heard of.
    const data =
      "0xcf511cf7" +
      BigInt(LAX_MAINNET).toString(16).padStart(64, "0") +
      lithicSelector("sweep_everything(address)").slice(2) +
      (0x60n).toString(16).padStart(64, "0") +
      "0000000000000000000000000000000000000000000000000000000000000028" +
      encodeLval([{ type: "address", value: vault.address }]).slice(2) +
      "00".repeat(24);
    const decoded = await decodeCall({ target: LITHIC_GATEWAY, value: 0n, data }, 0, { vault: vault.address, registry: registry() });

    expect(decoded.kind).toBe("lithic-call");
    expect(decoded.decoded).toBe(false);
    expect(decoded.summary).toContain("Unknown Lithic function");
    const warning = decoded.warnings.find((w) => w.code === "lithic-unknown-selector");
    expect(warning?.level).toBe("danger");
    // A Lithic selector is the full keccak, so the name genuinely cannot be recovered from it.
    expect(warning!.message).toMatch(/full keccak/i);
  });

  it("refuses non-canonical gateway calldata instead of summarising it", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const good = callBuilders.lithicTransfer(LAX_MAINNET, randomWallet().address, 1n);
    const decoded = await decodeCall({ ...good, data: good.data + "ff" }, 0, { vault: vault.address, registry: registry() });

    expect(decoded.kind).toBe("unknown-call");
    expect(decoded.decoded).toBe(false);
    expect(decoded.summary).toContain("Unreadable call to the LithoVM gateway");
    expect(decoded.warnings.find((w) => w.code === "lithic-undecodable")?.level).toBe("danger");
  });

  it("flags LITHO sent with a Lithic call, which fails and burns all the gas", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const call = callBuilders.lithicTransfer(LAX_MAINNET, randomWallet().address, 1n);
    const decoded = await decodeCall({ ...call, value: 10n ** 18n }, 0, { vault: vault.address, registry: registry() });

    const warning = decoded.warnings.find((w) => w.code === "lithic-value");
    expect(warning?.level).toBe("danger");
    expect(warning!.message).toMatch(/burns all the gas/i);
  });

  it("flags a Lithic deployment, which a vault cannot make", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const decoded = await decodeCall(
      { target: LITHIC_GATEWAY, value: 0n, data: "0x36605535" + "00".repeat(96) },
      0,
      { vault: vault.address, registry: registry() },
    );

    expect(decoded.summary).toContain("Deploy a Lithic");
    expect(decoded.warnings.find((w) => w.code === "lithic-deploy-from-vault")?.level).toBe("danger");
  });

  it("shows base units and says so when the token is not one this release verified", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const call = callBuilders.lithicTransfer(LAX_MAINNET, randomWallet().address, 25n * 10n ** 18n);
    const decoded = await decodeCall(call, 0, { vault: vault.address, registry: registry(false) });

    expect(decoded.kind).toBe("lithic-transfer");
    expect(decoded.asset).toBeNull();
    expect(decoded.summary).toContain("base units");
    expect(decoded.summary).not.toContain("25 LAX"); // never a formatted amount we cannot justify
    expect(decoded.warnings.find((w) => w.code === "lithic-unverified-token")?.level).toBe("warning");
  });

  it("says a Lithic read in a proposal changes nothing", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const data = gatewayCallData(LAX_MAINNET, "balance_of(address)", [{ type: "address", value: vault.address }]);
    const decoded = await decodeCall({ target: LITHIC_GATEWAY, value: 0n, data }, 0, { vault: vault.address, registry: registry() });

    expect(decoded.kind).toBe("lithic-call");
    expect(decoded.decoded).toBe(true);
    expect(decoded.warnings.find((w) => w.code === "lithic-read")?.level).toBe("info");
  });
});
