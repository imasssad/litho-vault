import { AbiCoder, getAddress } from "ethers";
import { describe, expect, it } from "vitest";
import { LithoVault } from "../src/vault";
import { Registry } from "../src/registry";
import { STANDARD } from "../src/constants";

const ADDRESS = getAddress("0x602699fa64ab8f981e074e267bae633d00000000");

/** What ethers throws when the node ran the call and the call reverted. */
const reverted = () => Object.assign(new Error("execution reverted"), { code: "CALL_EXCEPTION" });
/** What ethers throws when the ABI cannot decode the return — an address with no code. */
const undecodable = () => Object.assign(new Error('could not decode result data (value="0x")'), { code: "BAD_DATA" });
/** What a phone on a dropped connection, a rate-limited RPC or a CORS refusal looks like. */
const unreachable = () => Object.assign(new Error("could not detect network"), { code: "NETWORK_ERROR" });

function provider(opts: { call: () => never | string; code?: string }) {
  let calls = 0;
  const p = {
    call: async () => {
      calls++;
      return opts.call() as unknown as string;
    },
    getCode: async () => {
      if (opts.code === undefined) throw unreachable();
      return opts.code;
    },
    resolveName: async (n: string) => n,
    getNetwork: async () => ({ chainId: 9005n, name: "litho" }),
  };
  return Object.assign(p, { get calls() { return calls; } });
}

/** `standard()` returns a string, so the node returns it ABI-encoded, not as a JS string. */
const answering = (value: string) =>
  provider({ call: () => AbiCoder.defaultAbiCoder().encode(["string"], [value]) as never });

describe("whether an address is a Litho Vault, and whether we actually found out", () => {
  it("a chain that never answered is an ERROR, not 'this is not a vault'", async () => {
    // The bug this replaces: a bare `catch { return false }` turned a timeout into a verdict,
    // and the import screen printed "This address is not a Litho Vault on this network" beside
    // a Mainnet badge that is only build-time configuration. Nothing had been checked.
    const v = new LithoVault(ADDRESS, { provider: provider({ call: () => { throw unreachable(); } }) as never });
    await expect(v.checkIsVault()).rejects.toThrow(/could not detect network/);
    await expect(v.isVault()).rejects.toThrow(/could not detect network/);
  });

  it("a revert with nothing deployed there is 'not-a-contract'", async () => {
    const v = new LithoVault(ADDRESS, { provider: provider({ call: () => { throw undecodable(); }, code: "0x" }) as never });
    expect(await v.checkIsVault()).toBe("not-a-contract");
    expect(await v.isVault()).toBe(false);
  });

  it("a revert from something that IS deployed is 'contract-not-a-vault'", async () => {
    const v = new LithoVault(ADDRESS, { provider: provider({ call: () => { throw reverted(); }, code: "0x6080" }) as never });
    expect(await v.checkIsVault()).toBe("contract-not-a-vault");
    expect(await v.isVault()).toBe(false);
  });

  it("a contract answering the standard is a vault", async () => {
    const v = new LithoVault(ADDRESS, { provider: answering(STANDARD) as never });
    expect(await v.checkIsVault()).toBe("vault");
    expect(await v.isVault()).toBe(true);
  });

  it("a contract answering some OTHER standard is not a vault, and needs no second read", async () => {
    const p = answering("LEP100-99");
    const v = new LithoVault(ADDRESS, { provider: p as never });
    expect(await v.checkIsVault()).toBe("contract-not-a-vault");
  });

  it("the registry never CACHES a failure to reach the chain as 'not a vault'", async () => {
    // Worse than the one-off wrong answer: the old code cached it, so a single blip kept
    // answering for the life of the registry instance, long after the chain came back.
    let fail = true;
    const p = {
      getCode: async () => "0x6080",
      call: async () => {
        if (fail) throw unreachable();
        return undefined as never;
      },
    };
    const registry = new Registry(p as never);
    await expect(registry.isLithoVault(ADDRESS)).rejects.toThrow(/could not detect network/);
    // The chain comes back and now reverts: a real, decisive "no".
    fail = false;
    p.call = async () => { throw reverted(); };
    expect(await registry.isLithoVault(ADDRESS)).toBe(false);
  });
});
