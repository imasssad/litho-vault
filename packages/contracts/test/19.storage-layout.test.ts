// The storage-layout test the upgrade design note promises (docs/UPGRADEABLE_PROXY_DESIGN.md:
// "a storage-layout test that fails when a field is reordered or inserted"; Autha LVT-R2 found
// the promise unkept). An ERC-1967 upgrade keeps the proxy's storage and swaps the code that
// reads it, so a reordered or inserted field makes the new code read the old vault's balances,
// signers and proposals THROUGH THE WRONG SLOTS — silently. The discipline is append-only: a new
// release may add state after everything that exists, and may touch nothing that exists.
//
// The baseline is committed (test/storage-layout.baseline.json). Until the first proxy release is
// DEPLOYED it is simply the current layout — no proxy vault exists on chain, so there is no live
// storage to defend yet and a regeneration is an ordinary reviewed change (Autha O-16 corrected
// this header, whose first version claimed the baseline was "the layout of the release line
// vaults already run"). FROM THE FIRST DEPLOYED PROXY RELEASE ON, THE BASELINE IS FROZEN: it must
// be regenerated exactly once, at that release's commit, and any later diff to it is a change to
// LIVE vault storage that gets reviewed like one — meaning appends only, with the deployment
// record and standard inputs of the release that froze it submitted alongside.
// This test compares the compiled layout against it:
//   - every baseline variable must still exist, with the same slot, offset, type and name;
//   - anything new must live strictly after the last baseline slot.
// When a release legitimately appends state, regenerate the baseline with
// `UPDATE_STORAGE_LAYOUT=1 npx hardhat test test/19.storage-layout.test.ts` and commit the diff —
// the diff IS the reviewable record that only appends happened.
import { expect } from "chai";
import { artifacts } from "hardhat";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

interface LayoutEntry {
  label: string;
  slot: string;
  offset: number;
  type: string;
}

const FQN = "contracts/LithoVaultAccount.sol:LithoVaultAccount";
const BASELINE = path.join(__dirname, "storage-layout.baseline.json");

/**
 * Type identifiers carry AST ids that change with any edit anywhere in the file
 * (t_contract(SignatureOracle)4471), so they are stripped: what must not change is the KIND of
 * thing in the slot, not the compiler's internal numbering.
 */
function normalizeType(t: string): string {
  return t.replace(/\)\d+/g, ")");
}

async function compiledLayout(): Promise<LayoutEntry[]> {
  const buildInfo = await artifacts.getBuildInfo(FQN);
  expect(buildInfo, `build info for ${FQN}`).to.not.equal(undefined);
  const [source, name] = FQN.split(":") as [string, string];
  const contract = (buildInfo!.output.contracts[source] as Record<string, unknown>)[name] as {
    storageLayout?: { storage: { label: string; slot: string; offset: number; type: string }[] };
  };
  expect(contract.storageLayout, "storageLayout in the compiler output (hardhat.config.ts outputSelection)").to.not.equal(undefined);
  return contract.storageLayout!.storage.map((s) => ({
    label: s.label,
    slot: s.slot,
    offset: s.offset,
    type: normalizeType(s.type),
  }));
}

describe("19 · Storage layout is append-only across releases", function () {
  it("every variable the released layout has is still at its slot, and new state only appends", async function () {
    const layout = await compiledLayout();

    if (process.env.UPDATE_STORAGE_LAYOUT) {
      writeFileSync(BASELINE, `${JSON.stringify(layout, null, 2)}\n`);
      // The write is the point of the run; falling through makes it also assert self-consistency.
    }

    const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as LayoutEntry[];
    expect(baseline.length, "the committed baseline is not empty").to.be.greaterThan(0);

    // 1. Nothing that exists moved, changed type, or disappeared. Compared position by position:
    //    an insertion shifts everything after it and fails loudly at the first shifted entry.
    for (let i = 0; i < baseline.length; i++) {
      const want = baseline[i]!;
      const got = layout[i];
      expect(
        got,
        `variable #${i} (${want.label} at slot ${want.slot}) was removed; removing state reassigns every later slot`,
      ).to.not.equal(undefined);
      expect(got, `variable #${i}: expected ${want.label} at slot ${want.slot} offset ${want.offset} (${want.type})`).to.deep.equal(want);
    }

    // 2. Anything beyond the baseline is an append: strictly after the last baseline slot.
    const lastSlot = BigInt(baseline[baseline.length - 1]!.slot);
    for (const extra of layout.slice(baseline.length)) {
      expect(
        BigInt(extra.slot) > lastSlot,
        `new variable ${extra.label} sits at slot ${extra.slot}, inside the released layout (last released slot ${lastSlot}); new state must only append`,
      ).to.equal(true);
    }
  });

  it("the proxy itself declares no storage, so nothing can collide with the implementation's", async function () {
    const buildInfo = await artifacts.getBuildInfo("contracts/proxy/LithoVaultProxy.sol:LithoVaultProxy");
    const contract = (buildInfo!.output.contracts["contracts/proxy/LithoVaultProxy.sol"] as Record<string, unknown>)["LithoVaultProxy"] as {
      storageLayout?: { storage: unknown[] };
    };
    expect(contract.storageLayout!.storage).to.deep.equal([]);
  });
});
