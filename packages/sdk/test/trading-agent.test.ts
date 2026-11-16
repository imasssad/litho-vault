import { describe, expect, it } from "vitest";
import { NATIVE_ASSET, SignerType, accountInterface, tradingAgentCalls } from "../src";

const VAULT = "0x899Bfa1BE123c5973Afe87fE78cE256EE4d29689";
const AGENT = "0x1111111111111111111111111111111111111111";
const ROUTER = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";
const SWAP = "0x7d3d6522";

const base = {
  agent: AGENT,
  threshold: 2,
  router: ROUTER,
  selectors: [SWAP] as const,
  assets: [{ asset: TOKEN, maxPerTx: 100n, maxPerDay: 500n }],
  minHumanCosigners: 1,
  maxTxPerDay: 20,
  validUntil: 1800000000n,
};

interface Decoded {
  name: string;
  args: ReturnType<typeof accountInterface.parseTransaction> extends null ? never : any;
}

/** Decode the batch back into {function, args} so the test reads the calls, not the calldata. */
function decoded(calls: { data: string }[]): Decoded[] {
  return calls.map((c) => {
    const parsed = accountInterface.parseTransaction({ data: c.data });
    if (!parsed) throw new Error(`a call in the batch is not an account function: ${c.data.slice(0, 10)}`);
    return { name: parsed.name, args: parsed.args };
  });
}

/** The nth decoded call, with a message naming the batch when the shape is not what we expect. */
function at(calls: Decoded[], index: number, name: string): Decoded {
  const call = calls[index];
  if (!call) throw new Error(`the batch has no call ${index}; it has ${calls.length}`);
  if (call.name !== name) throw new Error(`call ${index} is ${call.name}, expected ${name}`);
  return call;
}

describe("a trading agent is set up with the limit that bounds it", () => {
  it("adds the agent, opens the router at level 2 and sets the account-wide limit together", () => {
    const { calls } = tradingAgentCalls(VAULT, base);
    const names = decoded(calls).map((c) => c.name);
    expect(names).toEqual([
      "addSigner",
      "setAgentPermission",
      "setAgentTarget",
      "setAgentSelector",
      "setAssetLimit",
      "setAgentAssetLimit",
    ]);

    const all = decoded(calls);
    const addSigner = at(all, 0, "addSigner");
    const permission = at(all, 1, "setAgentPermission");
    const target = at(all, 2, "setAgentTarget");
    const selector = at(all, 3, "setAgentSelector");
    const accountWide = at(all, 4, "setAssetLimit");
    const agentCap = at(all, 5, "setAgentAssetLimit");
    expect(addSigner.args[1]).toBe(BigInt(SignerType.AGENT));
    expect(addSigner.args[2]).toBe(2n); // the threshold is carried, not changed
    // Level 2, because a swap is calldata the vault cannot account for.
    expect(target.args[2]).toBe(2n);
    expect(selector.args[1]).toBe(SWAP);
    // The account-wide limit is the one that binds every outflow of the token, whoever moves it.
    expect(accountWide.args[0].toLowerCase()).toBe(TOKEN.toLowerCase());
    expect(accountWide.args[1]).toBe(100n);
    expect(accountWide.args[2]).toBe(500n);
    expect(agentCap.args[1].toLowerCase()).toBe(TOKEN.toLowerCase());
    // A bot proposes; humans approve.
    expect(permission.args[1].canApprove).toBe(false);
    expect(permission.args[1].canExecute).toBe(false);
    expect(permission.args[1].enabled).toBe(true);
  });

  it("every call is a self-call on the vault, so the timelock and epoch bump apply", () => {
    const { calls } = tradingAgentCalls(VAULT, base);
    for (const call of calls) {
      expect(call.target.toLowerCase()).toBe(VAULT.toLowerCase());
      expect(call.value).toBe(0n);
    }
  });

  it("says plainly that level 2 takes the agent's caps out of the picture", () => {
    const { warnings } = tradingAgentCalls(VAULT, base);
    expect(warnings[0]).toContain("any calldata");
    expect(warnings[0]).toContain("account-wide limit");
  });

  it("refuses the configuration Autha LVT-01 is about: level 2 with nothing bounding it", () => {
    expect(() => tradingAgentCalls(VAULT, { ...base, assets: [] })).toThrow(/at least one asset/);
    expect(() => tradingAgentCalls(VAULT, { ...base, assets: [{ asset: TOKEN, maxPerTx: 0n, maxPerDay: 0n }] })).toThrow(
      /does not bound anything/,
    );
  });

  it("refuses limits that cannot bind, and addresses that make no sense", () => {
    expect(() => tradingAgentCalls(VAULT, { ...base, assets: [{ asset: TOKEN, maxPerTx: 600n, maxPerDay: 500n }] })).toThrow(/cannot bind/);
    expect(() => tradingAgentCalls(VAULT, { ...base, router: AGENT })).toThrow(/cannot be the same/);
    expect(() => tradingAgentCalls(VAULT, { ...base, agent: VAULT })).toThrow(/its own agent/);
    expect(() => tradingAgentCalls(VAULT, { ...base, selectors: [] })).toThrow(/at least one function/);
    expect(() => tradingAgentCalls(VAULT, { ...base, selectors: ["0x1234"] as never })).toThrow(/4-byte selector/);
  });

  it("warns about an agent with no end date and no human co-signer", () => {
    const { warnings } = tradingAgentCalls(VAULT, { ...base, validUntil: 0n, minHumanCosigners: 0 });
    expect(warnings.join(" ")).toContain("no end date");
    expect(warnings.join(" ")).toContain("No human");
  });

  it("takes native LITHO as a limited asset", () => {
    const { calls } = tradingAgentCalls(VAULT, { ...base, assets: [{ asset: NATIVE_ASSET, maxPerTx: 1n, maxPerDay: 2n }] });
    const limit = decoded(calls).find((c) => c.name === "setAssetLimit");
    if (!limit) throw new Error("the batch has no setAssetLimit");
    expect(limit.args[0]).toBe(NATIVE_ASSET);
  });
});
