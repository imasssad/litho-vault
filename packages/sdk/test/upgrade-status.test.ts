// upgradeStatus decides whether a dashboard tells someone their vault is out of date, and the
// answer leads to moving funds between addresses. The cases that matter are the ones where it must
// REFUSE to say so: an address it cannot read, a chain with nothing published, a vault already on
// the current implementation. Telling a signer to migrate when they did not need to is worse than
// staying quiet, because the migration itself is the risky part.
import { describe, expect, it } from "vitest";
import { PUBLISHED_DEPLOYMENTS } from "../src/generated/deployments";
import { cloneImplementation, upgradeStatus } from "../src/migrate";

const CHAIN = 9005;
const published = PUBLISHED_DEPLOYMENTS[CHAIN]!;

/** EIP-1167 runtime code for a clone of `implementation`. */
const cloneCode = (implementation: string) =>
  `0x363d3d373d3d3d363d73${implementation.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`;

/** A provider that answers getCode and nothing else: that is all this reads. */
const providerReturning = (code: string) => ({ getCode: async () => code }) as never;

const SOMEWHERE = "0x1111111111111111111111111111111111111111";
const OLD_IMPLEMENTATION = "0x0d3A04E3956D2d912E45AD701faFD4F735737E02"; // v1.0.1 on chain 9005

describe("telling a vault it can upgrade", () => {
  it("says so when the clone points at an older implementation", async () => {
    const status = await upgradeStatus(SOMEWHERE, CHAIN, providerReturning(cloneCode(OLD_IMPLEMENTATION)));

    expect(status.available).toBe(true);
    expect(status.reason).toBe("upgrade-available");
    expect(status.current?.toLowerCase()).toBe(OLD_IMPLEMENTATION.toLowerCase());
    expect(status.latest).toBe(published.implementation);
    expect(status.deployment?.factory).toBe(published.factory);
  });

  it("stays quiet when the vault already runs the current implementation", async () => {
    const status = await upgradeStatus(SOMEWHERE, CHAIN, providerReturning(cloneCode(published.implementation)));

    expect(status.available).toBe(false);
    expect(status.reason).toBe("current");
    expect(status.current).toBe(published.implementation);
  });

  it("is not fooled by case: an address differing only in checksum is the same implementation", async () => {
    const status = await upgradeStatus(SOMEWHERE, CHAIN, providerReturning(cloneCode(published.implementation.toUpperCase().replace("0X", "0x"))));
    expect(status.available).toBe(false);
    expect(status.reason).toBe("current");
  });

  it("refuses to guess when the code is not a minimal clone", async () => {
    // A contract that is not one of ours, or an EOA: there is no implementation to compare, so
    // there is nothing to say. Reporting "out of date" here would be a guess about someone's funds.
    for (const code of ["0x", "0x6080604052348015600f57600080fd5b50", cloneCode(OLD_IMPLEMENTATION).slice(0, -2)]) {
      const status = await upgradeStatus(SOMEWHERE, CHAIN, providerReturning(code));
      expect(status.available).toBe(false);
      expect(status.reason).toBe("not-a-clone");
      expect(status.current).toBeNull();
    }
  });

  it("refuses when the chain has no published deployment to upgrade to", async () => {
    // It can read the vault, but there is nowhere to send it. Offering an upgrade with no target
    // would produce a migration plan pointing at an address that does not exist.
    const status = await upgradeStatus(SOMEWHERE, 31337, providerReturning(cloneCode(OLD_IMPLEMENTATION)));

    expect(status.available).toBe(false);
    expect(status.reason).toBe("no-published-deployment");
    expect(status.latest).toBeNull();
    expect(status.current).not.toBeNull(); // it did read the vault
  });

  it("reads the implementation out of the clone's own code, not from a record", async () => {
    // The point of reading bytecode: a vault created by a factory nobody published still answers.
    const unknownBuild = "0x00000000000000000000000000000000DeaDBeef";
    expect(cloneImplementation(cloneCode(unknownBuild))?.toLowerCase()).toBe(unknownBuild.toLowerCase());

    const status = await upgradeStatus(SOMEWHERE, CHAIN, providerReturning(cloneCode(unknownBuild)));
    expect(status.available).toBe(true);
    expect(status.current?.toLowerCase()).toBe(unknownBuild.toLowerCase());
  });
});
