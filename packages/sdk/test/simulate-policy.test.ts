import { JsonRpcProvider, parseEther, type Provider } from "ethers";
import { describe, expect, it } from "vitest";
import {
  NATIVE_ASSET,
  SignerType,
  adminCalls,
  approximateExecutionGas,
  callBuilders,
  collectSpends,
  delayForCalls,
  estimateFee,
  proposalIdFromReceipt,
  simulateCalls,
  simulateExecution,
} from "../src";
import { account, addresses, createVault, keys, mock, provider, randomWallet } from "./helpers";

const alice = account(1);
const bob = account(2);

describe("simulation", () => {
  it("runs a batch in order as the vault and measures balance changes", async () => {
    const { vault } = await createVault(keys(1, 2), 2, 1, parseEther("2"));
    const token = mock("MockToken", addresses.token);
    await (await token.getFunction("mint")(vault.address, 500n)).wait();
    const to = randomWallet().address;
    const result = await simulateCalls(
      provider,
      vault.address,
      [callBuilders.native(to, parseEther("0.5")), callBuilders.tokenTransfer(addresses.token, to, 200n)],
      [addresses.token],
    );
    expect(result.method).toBe("batch");
    expect(result.success).toBe(true);
    expect(result.calls.map((c) => c.outcome)).toEqual(["ok", "ok"]);
    expect(result.balanceChanges).toEqual([
      { asset: NATIVE_ASSET, before: parseEther("2"), after: parseEther("1.5"), delta: -parseEther("0.5") },
      { asset: addresses.token, before: 500n, after: 300n, delta: -200n },
    ]);
    // Nothing was actually sent.
    expect(await provider.getBalance(vault.address)).toBe(parseEther("2"));
  });

  it("stops at the first failing call, like the vault", async () => {
    const { vault } = await createVault(keys(1, 2), 2, 1, parseEther("1"));
    const recorder = mock("CallRecorder", addresses.recorder);
    const result = await simulateCalls(provider, vault.address, [
      callBuilders.raw(addresses.recorder, recorder.interface.encodeFunctionData("fail")),
      callBuilders.native(bob.address, 1n),
    ]);
    expect(result.success).toBe(false);
    expect(result.calls.map((c) => c.outcome)).toEqual(["failed", "not-run"]);
    expect(result.error?.message).toBe("CallRecorder: fail");
  });

  it("checks configuration self-calls against the current settings", async () => {
    const { vault } = await createVault(keys(1, 2), 1, 1);
    const admin = adminCalls(vault.address);
    const ok = await simulateCalls(provider, vault.address, [admin.changeThreshold(2)]);
    expect(ok.success).toBe(true);
    const bad = await simulateCalls(provider, vault.address, [admin.changeThreshold(3)]);
    expect(bad.success).toBe(false);
    expect(bad.error?.name).toBe("InvalidThreshold");
    const mixed = await simulateCalls(provider, vault.address, [callBuilders.native(bob.address, 0n), admin.addSigner(randomWallet().address, SignerType.KEY, 1)]);
    expect(mixed.calls.map((c) => c.outcome)).toEqual(["ok", "ok"]);
  });

  it("falls back to per-call simulation when the node rejects state overrides", async () => {
    const { vault } = await createVault(keys(1, 2), 2, 1, parseEther("1"));
    class NoOverride extends JsonRpcProvider {
      override async send(method: string, params: unknown[]) {
        if (method === "eth_call" && params.length > 2) throw new Error("state override not supported");
        return super.send(method, params);
      }
    }
    const limited = new NoOverride(provider._getConnection().url, undefined, { staticNetwork: true, cacheTimeout: -1 });
    const result = await simulateCalls(limited, vault.address, [callBuilders.native(bob.address, 1n), callBuilders.native(alice.address, 1n)]);
    expect(result.method).toBe("per-call");
    expect(result.success).toBe(true);
    expect(result.notes.join(" ")).toMatch(/one by one/);
  });

  it("simulates the vault's real execute() for a ready proposal", async () => {
    const { vault } = await createVault(keys(1, 2), 1, 1, parseEther("1"));
    const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([callBuilders.native(bob.address, 1n)])).wait());
    const ok = await simulateExecution(provider, vault.address, id, alice.address);
    expect(ok.success).toBe(true);
    expect(ok.gasUsed).toBeGreaterThan(0n);
    const other = randomWallet().address;
    const denied = await simulateExecution(provider, vault.address, id, other);
    expect(denied.error?.name).toBe("NotAuthorized");
  });
});

describe("policy mirror", () => {
  it("collects the same spends as the vault stores", async () => {
    const { vault } = await createVault(keys(1, 2), 2, 1, parseEther("1"));
    const calls = [
      callBuilders.native(bob.address, 3n),
      callBuilders.tokenTransfer(addresses.token, bob.address, 10n),
      callBuilders.tokenApprove(addresses.token, bob.address, 5n),
      callBuilders.contractCall(addresses.token, ["function transferFrom(address,address,uint256)"], "transferFrom", [vault.address, bob.address, 2n]),
      callBuilders.contractCall(addresses.token, ["function transferFrom(address,address,uint256)"], "transferFrom", [bob.address, alice.address, 99n]),
      callBuilders.raw(addresses.token, "0xa9059cbb1234"),
      callBuilders.native(alice.address, 4n),
    ];
    const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose(calls)).wait());
    const onchain = await vault.proposalSpends(id);
    expect(collectSpends(vault.address, calls)).toEqual(onchain);
  });

  it("computes the same timelock as the vault, including the protective fast path", async () => {
    const { vault } = await createVault(keys(1, 2), 1, 1, parseEther("1"));
    const admin = adminCalls(vault.address);
    const setup = proposalIdFromReceipt(
      await (await vault.withSigner(alice).propose([admin.setSelfCallDelay("changeThreshold", 7200), admin.setDefaultDelay(600)])).wait(),
    );
    await (await vault.withSigner(alice).execute(setup)).wait();
    const snapshot = await vault.snapshot();
    const cases = [
      [callBuilders.native(bob.address, 1n)],
      [admin.changeThreshold(1)],
      [admin.setSelfCallDelay("changeThreshold", 0)],
      [admin.cancelProposal(1n)],
      [admin.cancelProposal(1n), callBuilders.native(bob.address, 1n)],
    ];
    for (const calls of cases) {
      const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose(calls)).wait());
      const p = await vault.proposal(id);
      expect(delayForCalls(snapshot, calls)).toBe(p.executableAt - p.createdAt);
    }
  });
});

describe("fees", () => {
  it("estimates fees and the pre-approval approximation bounds real execution gas", async () => {
    const { vault } = await createVault(keys(1, 2, 3), 1, 1, parseEther("1"));
    const calls = Array.from({ length: 5 }, () => callBuilders.native(randomWallet().address, 1n));
    const fee = await estimateFee(provider, { from: alice.address, to: bob.address, value: 1n });
    expect(fee.gasLimit).toBeGreaterThanOrEqual(21_000n);
    expect(fee.maxFee).toBe(fee.gasLimit * fee.pricePerGas);
    const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose(calls)).wait());
    const sim = await simulateCalls(provider, vault.address, calls);
    const receipt = await (await vault.withSigner(alice).execute(id)).wait();
    expect(approximateExecutionGas(calls, 3, sim.gasUsed)).toBeGreaterThan(receipt!.gasUsed);
  });

  it("a fee too small for 8 decimals reads as less than that, never as 0; a zero gas price as 0", async () => {
    const chain = (price: bigint) =>
      ({ estimateGas: async () => 21_000n, getFeeData: async () => ({ maxFeePerGas: price, gasPrice: price }) }) as unknown as Provider;
    expect((await estimateFee(chain(1n), { to: bob.address })).formatted).toBe("< 0.00000001 LITHO");
    expect((await estimateFee(chain(0n), { to: bob.address })).formatted).toBe("0 LITHO");
    expect((await estimateFee(chain(10n ** 9n), { to: bob.address })).formatted).toBe("0.0000252 LITHO");
  });
});
