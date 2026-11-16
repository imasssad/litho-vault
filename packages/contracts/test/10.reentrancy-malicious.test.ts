import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import {
  DAY,
  SignerType,
  ZERO_HASH,
  call,
  createAccount,
  deploySystem,
  errorName,
  govern,
  increaseTime,
  proposeAndApprove,
  selfCall,
  signatureBundle,
} from "./helpers";

describe("10 · Reentrancy and malicious calldata", function () {
  async function probeFixture() {
    const system = await deploySystem();
    const [deployer, alice, bob, frank, g1, g2] = await ethers.getSigners();
    const probe = await (await ethers.getContractFactory("ReentrancyProbe")).deploy();
    const account = await createAccount(
      system.factory,
      [alice.address, bob.address, await probe.getAddress(), g1.address, g2.address],
      [SignerType.KEY, SignerType.KEY, SignerType.CONTRACT, SignerType.RECOVERY, SignerType.RECOVERY],
      2,
    );
    await deployer.sendTransaction({ to: await account.getAddress(), value: ethers.parseEther("5") });
    await probe.configure(await account.getAddress(), "0x");
    return { ...system, account, probe, deployer, alice, bob, frank, g1, g2 };
  }

  /** Execute a proposal that calls the probe, which calls back into the account with `callback`. */
  async function reenter(f: Awaited<ReturnType<typeof probeFixture>>, callback: string) {
    await f.probe.configure(await f.account.getAddress(), callback);
    const id = await proposeAndApprove(
      f.account,
      f.alice,
      [call(await f.probe.getAddress(), f.probe.interface.encodeFunctionData("trigger"))],
      [f.bob],
    );
    await f.account.connect(f.alice).execute(id);
    expect(await f.probe.callbackSucceeded()).to.equal(false);
    return errorName(f.account.interface, await f.probe.callbackRevertData());
  }

  it("blocks executing a DIFFERENT ready proposal from inside an execution (the lock, not AlreadyExecuted)", async function () {
    const f = await loadFixture(probeFixture);
    const other = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", ethers.parseEther("1"))], [f.bob]);
    expect(await reenter(f, f.account.interface.encodeFunctionData("execute", [other]))).to.equal("Reentrancy");
    expect((await f.account.proposal(other)).status).to.equal(1n); // still PENDING
  });

  it("blocks re-executing the same proposal", async function () {
    const f = await loadFixture(probeFixture);
    expect(await reenter(f, f.account.interface.encodeFunctionData("execute", [1]))).to.equal("Reentrancy");
  });

  it("blocks re-entering approve, propose, revoke, cancel and the signature paths", async function () {
    const f = await loadFixture(probeFixture);
    const probeAddr = await f.probe.getAddress();
    // An open proposal the probe (a CONTRACT signer) proposed and therefore approved.
    await f.probe.forward(f.account.interface.encodeFunctionData("propose", [[call(f.frank.address)], 0, 0, ZERO_HASH]));
    const probeOwned = await f.account.proposalCount();
    expect(await f.account.isApproved(probeOwned, probeAddr)).to.equal(true);
    const open = await proposeAndApprove(f.account, f.alice, [call(f.frank.address)]);
    const bundle = await signatureBundle([f.bob], f.account, open);
    const callbacks = [
      f.account.interface.encodeFunctionData("approve", [open]),
      f.account.interface.encodeFunctionData("propose", [[call(f.frank.address)], 0, 0, ZERO_HASH]),
      f.account.interface.encodeFunctionData("revoke", [probeOwned]),
      f.account.interface.encodeFunctionData("cancel", [probeOwned]),
      f.account.interface.encodeFunctionData("approveWithSignatures", [open, bundle]),
      f.account.interface.encodeFunctionData("executeWithSignatures", [open, bundle]),
    ];
    for (const cb of callbacks) expect(await reenter(f, cb)).to.equal("Reentrancy");
    expect(await f.account.isApproved(open, probeAddr)).to.equal(false);
    expect((await f.account.proposal(probeOwned)).status).to.equal(1n);
  });

  it("a contract called during execution cannot reach admin functions", async function () {
    const f = await loadFixture(probeFixture);
    expect(await reenter(f, f.account.interface.encodeFunctionData("addSigner", [f.frank.address, SignerType.KEY, 1]))).to.equal(
      "OnlySelf",
    );
    expect(await reenter(f, f.account.interface.encodeFunctionData("changeThreshold", [1]))).to.equal("OnlySelf");
  });

  it("proposals cannot call the shared guards directly (settings bypass)", async function () {
    const f = await loadFixture(probeFixture);
    const ai = f.aiGuard.interface.encodeFunctionData("setConfig", [
      { mode: 0, failMode: 0, attester: ethers.ZeroAddress, maxRiskScore: 0, moderateRisk: 0, highRisk: 0, moderateThreshold: 0, highThreshold: 0 },
    ]);
    const rec = f.recoveryGuard.interface.encodeFunctionData("setConfig", [{ enabled: true, threshold: 9, delay: DAY, window: DAY }]);
    for (const c of [call(await f.aiGuard.getAddress(), ai), call(await f.recoveryGuard.getAddress(), rec)]) {
      await expect(f.account.connect(f.alice).propose([c], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(f.account, "InvalidCalls");
    }
  });

  it("a recovery cannot be applied from inside an execution", async function () {
    const f = await loadFixture(probeFixture);
    const addr = await f.account.getAddress();
    await govern(f.account, [f.alice, f.bob], "configureRecovery", [{ enabled: true, threshold: 2, delay: DAY, window: DAY }]);
    await f.recoveryGuard.connect(f.g1).proposeRecovery(addr, f.alice.address, f.frank.address);
    await f.recoveryGuard.connect(f.g2).approveRecovery(addr, 1);
    await increaseTime(DAY);
    // A contract called during execution asks the guard to execute the matured request.
    await f.probe.configure(
      await f.recoveryGuard.getAddress(),
      f.recoveryGuard.interface.encodeFunctionData("executeRecovery", [addr, 1]),
    );
    const id = await proposeAndApprove(
      f.account,
      f.alice,
      [call(await f.probe.getAddress(), f.probe.interface.encodeFunctionData("trigger"))],
      [f.bob],
    );
    await f.account.connect(f.alice).execute(id);
    expect(await f.probe.callbackSucceeded()).to.equal(false);
    expect(errorName(f.account.interface, await f.probe.callbackRevertData())).to.equal("Reentrancy");
    expect((await f.recoveryGuard.requestOf(addr, 1)).executed).to.equal(false);
  });

  it("contains a return-data bomb and garbage self-calls as ordinary failures", async function () {
    const f = await loadFixture(probeFixture);
    const bomb = await (await ethers.getContractFactory("MaliciousTarget")).deploy();
    const id = await proposeAndApprove(f.account, f.alice, [call(await bomb.getAddress(), bomb.interface.encodeFunctionData("returnBomb"))], [f.bob]);
    await expect(f.account.connect(f.alice).execute(id)).to.be.revertedWithCustomError(f.account, "CallFailed");
    const junk = await proposeAndApprove(f.account, f.alice, [call(await f.account.getAddress(), "0xdeadbeef")], [f.bob]);
    await expect(f.account.connect(f.alice).execute(junk)).to.be.revertedWithCustomError(f.account, "CallFailed");
    const reinit = await proposeAndApprove(
      f.account,
      f.alice,
      [await selfCall(f.account, "initialize", [[f.frank.address], [SignerType.KEY], 1, 1, ethers.ZeroAddress])],
      [f.bob],
    );
    await expect(f.account.connect(f.alice).execute(reinit)).to.be.revertedWithCustomError(f.account, "CallFailed");
  });

  it("the account bytecode has no DELEGATECALL, CALLCODE or SELFDESTRUCT", async function () {
    const f = await loadFixture(probeFixture);
    const code = ethers.getBytes(await ethers.provider.getCode(await f.implementation.getAddress()));
    const forbidden = new Set([0xf4, 0xf2, 0xff]);
    const found: number[] = [];
    for (let i = 0; i < code.length; i++) {
      const op = code[i];
      if (op >= 0x60 && op <= 0x7f) {
        i += op - 0x5f; // skip PUSH data
        continue;
      }
      if (op === 0xfe) break; // INVALID marks the start of metadata / data section
      if (forbidden.has(op)) found.push(op);
    }
    expect(found).to.deep.equal([]);
  });
});
