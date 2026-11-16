import { expect } from "chai";
import { ethers } from "hardhat";
import fc from "fast-check";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import type { Signer } from "ethers";
import {
  APPROVAL_TYPES,
  SignerType,
  ZERO_HASH,
  approvalDomain,
  call,
  createAccount,
  deploySystem,
  proposeAndApprove,
  selfCall,
  signApproval,
  approvalStatus,
} from "./helpers";
import type { LithoVaultAccount } from "../typechain-types";

/**
 * Property-based fuzz tests (LEP100-15 §99): signer permutations, threshold changes, approval and
 * revocation ordering, nonce uniqueness, batch composition, policy/budget boundaries and timelock
 * edges. Each property runs against fresh accounts on a snapshot of the same deployment.
 * Set FUZZ_RUNS to raise the number of runs (CI uses the default; a nightly job can go higher).
 */
const RUNS = Number(process.env.FUZZ_RUNS ?? 20);
const SEED = process.env.FUZZ_SEED ? Number(process.env.FUZZ_SEED) : undefined;
const params = (numRuns = RUNS) => ({ numRuns, seed: SEED, endOnFailure: true });

let saltCounter = 0;
const freshSalt = () => ethers.id(`fuzz-${saltCounter++}`);

async function systemFixture() {
  const system = await deploySystem();
  const pool = await ethers.getSigners();
  return { ...system, pool };
}

async function readConfig(account: LithoVaultAccount) {
  const [signers, types] = await account.getSigners();
  const [humans, agents, guardians] = await account.signerCounts();
  return {
    signers: [...signers],
    types: types.map(Number),
    humans: Number(humans),
    agents: Number(agents),
    guardians: Number(guardians),
    threshold: Number(await account.threshold()),
    minHuman: Number(await account.minHumanApprovals()),
  };
}

async function assertInvariants(account: LithoVaultAccount) {
  const c = await readConfig(account);
  // LEP100-15 §8 / §100: 1 <= threshold <= eligible signers (humans in this profile).
  expect(c.threshold).to.be.gte(1);
  expect(c.threshold).to.be.lte(c.humans);
  expect(c.minHuman).to.be.gte(1);
  expect(c.minHuman).to.be.lte(Math.min(c.threshold, c.humans));
  expect(new Set(c.signers).size).to.equal(c.signers.length);
  expect(c.humans).to.equal(c.types.filter((t) => t === SignerType.KEY || t === SignerType.CONTRACT).length);
  expect(c.agents).to.equal(c.types.filter((t) => t === SignerType.AGENT).length);
  expect(c.guardians).to.equal(c.types.filter((t) => t === SignerType.RECOVERY).length);
  for (let i = 0; i < c.signers.length; i++) {
    expect(Number(await account.signerType(c.signers[i]))).to.equal(c.types[i]);
  }
  return c;
}

describe("11 · Property-based fuzz tests", function () {
  this.timeout(600_000);

  it("threshold boundary: a proposal is ready exactly when approvals reach M (random N, M, approver sets)", async function () {
    const { factory, pool } = await loadFixture(systemFixture);
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 7 }).chain((n) =>
          fc.tuple(fc.constant(n), fc.integer({ min: 1, max: n }), fc.subarray([...Array(n).keys()])),
        ),
        async ([n, m, approverIdx]) => {
          const signers = pool.slice(1, 1 + n);
          const account = await createAccount(factory, signers.map((s) => s.address), signers.map(() => SignerType.KEY), m, 1, freshSalt());
          await account.connect(signers[0]).propose([call(pool[19].address)], 0, 0, ZERO_HASH);
          const approvers = new Set([0, ...approverIdx]);
          for (const i of approvers) if (i !== 0) await account.connect(signers[i]).approve(1);
          const status = await approvalStatus(account, 1);
          expect(Number(status.humanApprovals)).to.equal(approvers.size);
          expect(status.thresholdMet).to.equal(approvers.size >= m);
          if (approvers.size >= m) {
            await account.connect(signers[0]).execute(1);
            await expect(account.connect(signers[0]).execute(1)).to.be.revertedWithCustomError(account, "NotPending");
          } else {
            await expect(account.connect(signers[0]).execute(1)).to.be.revertedWithCustomError(account, "NotReady");
          }
        },
      ),
      params(),
    );
  });

  it("approval and revocation ordering: the on-chain count always matches the model; execution is exactly-once", async function () {
    const { factory, pool } = await loadFixture(systemFixture);
    const op = fc.record({ approve: fc.boolean(), who: fc.integer({ min: 0, max: 4 }) });
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 16 }), async (ops) => {
        const signers = pool.slice(1, 6);
        const account = await createAccount(factory, signers.map((s) => s.address), signers.map(() => SignerType.KEY), 3, 1, freshSalt());
        await account.connect(signers[0]).propose([call(pool[19].address)], 0, 0, ZERO_HASH);
        const model = new Set<number>([0]);
        for (const { approve, who } of ops) {
          if (approve) {
            if (model.has(who)) {
              await expect(account.connect(signers[who]).approve(1)).to.be.revertedWithCustomError(account, "AlreadyApproved");
            } else {
              await account.connect(signers[who]).approve(1);
              model.add(who);
            }
          } else if (model.has(who)) {
            await account.connect(signers[who]).revoke(1);
            model.delete(who);
          } else {
            await expect(account.connect(signers[who]).revoke(1)).to.be.revertedWithCustomError(account, "NotApproved");
          }
          const status = await approvalStatus(account, 1);
          expect(Number(status.humanApprovals)).to.equal(model.size);
          expect(status.thresholdMet).to.equal(model.size >= 3);
        }
        if (model.size >= 3) {
          await account.connect(signers[0]).execute(1);
          await expect(account.connect(signers[1]).execute(1)).to.be.revertedWithCustomError(account, "NotPending");
        } else {
          await expect(account.connect(signers[0]).execute(1)).to.be.revertedWithCustomError(account, "NotReady");
        }
      }),
      params(),
    );
  });

  it("signer and threshold changes: random governance sequences never break the configuration invariants", async function () {
    const { factory, pool } = await loadFixture(systemFixture);
    const byAddress = new Map<string, Signer>(pool.map((s) => [s.address, s]));
    const action = fc.record({
      kind: fc.constantFrom("add", "remove", "replace", "threshold", "minHuman"),
      type: fc.constantFrom(SignerType.KEY, SignerType.AGENT, SignerType.RECOVERY),
      pick: fc.nat(),
      value: fc.integer({ min: 0, max: 8 }),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(action, { minLength: 1, maxLength: 6 }), async (actions) => {
        const initial = pool.slice(1, 4);
        const account = await createAccount(factory, initial.map((s) => s.address), initial.map(() => SignerType.KEY), 2, 1, freshSalt());
        let config = await assertInvariants(account);
        for (const a of actions) {
          const fresh = pool.slice(4, 19).find((s) => !config.signers.includes(s.address))!;
          const target = config.signers[a.pick % config.signers.length];
          const call_ =
            a.kind === "add"
              ? await selfCall(account, "addSigner", [fresh.address, a.type, a.value])
              : a.kind === "remove"
                ? await selfCall(account, "removeSigner", [target, a.value])
                : a.kind === "replace"
                  ? await selfCall(account, "replaceSigner", [target, fresh.address])
                  : a.kind === "threshold"
                    ? await selfCall(account, "changeThreshold", [a.value])
                    : await selfCall(account, "setMinHumanApprovals", [a.value]);
          const humans = config.signers.filter((_, i) => config.types[i] === SignerType.KEY).map((s) => byAddress.get(s)!);
          const quorum = humans.slice(0, config.threshold);
          const id = await proposeAndApprove(account, quorum[0], [call_], quorum.slice(1));
          try {
            await (await account.connect(quorum[0]).execute(id)).wait();
          } catch {
            // Invalid changes must revert atomically; the invariants below prove nothing leaked.
          }
          config = await assertInvariants(account);
        }
      }),
      params(Math.max(12, Math.round(RUNS / 2))),
    );
  });

  it("digests: the contract's EIP-712 digest equals a wallet's, and any mutation changes it", async function () {
    const { factory, pool } = await loadFixture(systemFixture);
    const callArb = fc.record({
      target: fc.constantFrom(...pool.slice(10, 15).map((s) => s.address)),
      value: fc.bigInt({ min: 0n, max: 10n ** 18n }),
      data: fc.uint8Array({ maxLength: 40 }).map((b) => ethers.hexlify(b)),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(callArb, { minLength: 1, maxLength: 4 }), fc.nat({ max: 3 }), async (calls, mutateIdx) => {
        const signers = pool.slice(1, 4);
        const account = await createAccount(factory, signers.map((s) => s.address), [1, 1, 1], 2, 1, freshSalt());
        await account.connect(signers[0]).propose(calls, 0, 0, ethers.id("meta"));
        const p = await account.proposal(1);
        const walletDigest = ethers.TypedDataEncoder.hash(await approvalDomain(account), APPROVAL_TYPES, {
          proposalId: 1n,
          calls,
          metadataHash: ethers.id("meta"),
          executableAt: p.executableAt,
          validUntil: p.validUntil,
          configEpoch: p.configEpoch,
        });
        expect(await account.approvalDigest(1)).to.equal(walletDigest);

        const mutated = calls.map((c) => ({ ...c }));
        const i = mutateIdx % mutated.length;
        mutated[i].value = mutated[i].value + 1n;
        await account.connect(signers[0]).propose(mutated, 0, 0, ethers.id("meta"));
        expect(await account.approvalDigest(2)).to.not.equal(await account.approvalDigest(1));
        const sigFor1 = await signApproval(signers[1], account, 1n);
        await expect(
          account.approveWithSignatures(2, [{ signer: signers[1].address, signature: sigFor1 }]),
        ).to.be.revertedWithCustomError(account, "InvalidSignature");
      }),
      params(),
    );
  });

  it("nonces: proposal IDs are unique and strictly increasing, and execution order is free", async function () {
    const { factory, pool } = await loadFixture(systemFixture);
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 6 }), fc.infiniteStream(fc.nat()), async (count, order) => {
        const signers = pool.slice(1, 3);
        const account = await createAccount(factory, signers.map((s) => s.address), [1, 1], 1, 1, freshSalt());
        const ids: bigint[] = [];
        for (let i = 0; i < count; i++) {
          ids.push(await proposeAndApprove(account, signers[i % 2], [call(pool[19].address)]));
        }
        expect(ids).to.deep.equal(ids.map((_, i) => BigInt(i + 1)));
        const pending = [...ids];
        const it = order[Symbol.iterator]();
        while (pending.length) {
          const [id] = pending.splice(it.next().value! % pending.length, 1);
          await account.connect(signers[0]).execute(id);
        }
        for (const id of ids) {
          await expect(account.connect(signers[0]).execute(id)).to.be.revertedWithCustomError(account, "NotPending");
        }
      }),
      params(),
    );
  });

  it("daily budget: executed token spend never exceeds the cap, and failures consume nothing", async function () {
    const { factory, pool } = await loadFixture(systemFixture);
    const token = await (await ethers.getContractFactory("MockToken")).deploy();
    await fc.assert(
      fc.asyncProperty(fc.array(fc.integer({ min: 1, max: 120 }), { minLength: 1, maxLength: 8 }), async (amounts) => {
        const signers = pool.slice(1, 2);
        const account = await createAccount(factory, [signers[0].address], [1], 1, 1, freshSalt());
        const tk = await token.getAddress();
        await token.mint(await account.getAddress(), 10_000n);
        const setLimit = await proposeAndApprove(account, signers[0], [await selfCall(account, "setAssetLimit", [tk, 0, 150])]);
        await account.connect(signers[0]).execute(setLimit);
        // The cap is per UTC day (`currentDay() = block.timestamp / 1 days`), so the model has to
        // follow the day rather than assume one. It used to assume one, which made the property
        // false whenever a run straddled midnight: the budget legitimately resets and the call
        // the model expected to revert succeeds. With enough runs that is reachable in a normal
        // evening — counterexample [40,18,56,117] against a 150/day cap, failing only because
        // the fourth landed in the next day. Each execution's block is pinned so the day the
        // expectation is computed from is the day the call runs in.
        let spent = 0;
        let day = await account.currentDay();
        for (const amount of amounts) {
          const id = await proposeAndApprove(account, signers[0], [
            call(tk, token.interface.encodeFunctionData("transfer", [pool[19].address, amount])),
          ]);
          const at = (await time.latest()) + 1;
          await time.setNextBlockTimestamp(at);
          const executionDay = BigInt(Math.floor(at / 86_400));
          if (executionDay !== day) {
            day = executionDay;
            spent = 0; // a new day: the cap starts again, which is the point of a daily cap
          }
          if (spent + amount <= 150) {
            await account.connect(signers[0]).execute(id);
            spent += amount;
          } else {
            await expect(account.connect(signers[0]).execute(id)).to.be.revertedWithCustomError(account, "BudgetExceeded");
          }
          expect(await account.currentDay()).to.equal(day);
          expect(await account.spentPerDay(tk, day)).to.equal(BigInt(spent));
        }
      }),
      params(),
    );
  });

  it("timelock edges: execution fails one second before executableAt and succeeds at it", async function () {
    const { factory, pool } = await loadFixture(systemFixture);
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 30 * 24 * 3600 }), async (delay) => {
        const signers = pool.slice(1, 2);
        const account = await createAccount(factory, [signers[0].address], [1], 1, 1, freshSalt());
        const set = await proposeAndApprove(account, signers[0], [await selfCall(account, "setDefaultDelay", [delay])]);
        await account.connect(signers[0]).execute(set);
        const id = await proposeAndApprove(account, signers[0], [call(pool[19].address)]);
        const { executableAt } = await account.proposal(id);
        const latest = (await ethers.provider.getBlock("latest"))!.timestamp;
        // With a 1-second delay, "one second before" is the proposal's own block: nothing to test.
        if (Number(executableAt) - 1 > latest) {
          await ethers.provider.send("evm_setNextBlockTimestamp", [Number(executableAt) - 1]);
          await expect(account.connect(signers[0]).execute(id)).to.be.revertedWithCustomError(account, "TimelockActive");
        } else {
          await expect(account.connect(signers[0]).execute.staticCall(id)).to.be.revertedWithCustomError(account, "TimelockActive");
        }
        await ethers.provider.send("evm_setNextBlockTimestamp", [Number(executableAt)]);
        await account.connect(signers[0]).execute(id);
      }),
      params(),
    );
  });

  it("stateful: random propose/approve/revoke/execute/cancel/threshold sequences always match a reference model", async function () {
    const { factory, pool } = await loadFixture(systemFixture);
    const op = fc.oneof(
      fc.record({ kind: fc.constant("propose" as const), who: fc.nat({ max: 4 }), value: fc.integer({ min: 0, max: 5 }) }),
      fc.record({ kind: fc.constant("approve" as const), who: fc.nat({ max: 4 }), pick: fc.nat() }),
      fc.record({ kind: fc.constant("revoke" as const), who: fc.nat({ max: 4 }), pick: fc.nat() }),
      fc.record({ kind: fc.constant("execute" as const), who: fc.nat({ max: 4 }), pick: fc.nat() }),
      fc.record({ kind: fc.constant("cancel" as const), who: fc.nat({ max: 4 }), pick: fc.nat() }),
      fc.record({ kind: fc.constant("threshold" as const), value: fc.integer({ min: 0, max: 6 }) }),
    );
    // `newThreshold` marks a governance proposal (changeThreshold) and its argument.
    type P = {
      proposer: number;
      value: bigint;
      approvals: Set<number>;
      status: "pending" | "executed" | "cancelled";
      epoch: number;
      newThreshold?: number;
    };
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 20 }), async (ops) => {
        const signers = pool.slice(1, 6);
        const account = await createAccount(factory, signers.map((s) => s.address), signers.map(() => SignerType.KEY), 3, 1, freshSalt());
        const addr = await account.getAddress();
        await pool[0].sendTransaction({ to: addr, value: 100n });
        const sink = pool[19].address;
        const model = { threshold: 3, epoch: 1, balance: 100n, proposals: new Map<bigint, P>() };
        const ids = () => [...model.proposals.keys()];
        const pickId = (n: number) => (ids().length ? ids()[n % ids().length] : 999n);
        const attempt = async (fn: () => Promise<unknown>) => {
          try {
            await ((await fn()) as { wait(): Promise<unknown> }).wait();
            return true;
          } catch {
            return false;
          }
        };

        for (const o of ops) {
          if (o.kind === "propose") {
            const ok = await attempt(() => account.connect(signers[o.who]).propose([call(sink, "0x", BigInt(o.value))], 0, 0, ZERO_HASH));
            expect(ok).to.equal(true);
            model.proposals.set(await account.proposalCount(), {
              proposer: o.who, value: BigInt(o.value), approvals: new Set([o.who]), status: "pending", epoch: model.epoch,
            });
          } else if (o.kind === "approve") {
            const id = pickId(o.pick);
            const p = model.proposals.get(id);
            const expectOk = !!p && p.status === "pending" && p.epoch === model.epoch && !p.approvals.has(o.who);
            expect(await attempt(() => account.connect(signers[o.who]).approve(id))).to.equal(expectOk);
            if (expectOk) p!.approvals.add(o.who);
          } else if (o.kind === "revoke") {
            const id = pickId(o.pick);
            const p = model.proposals.get(id);
            const expectOk = !!p && p.status === "pending" && p.approvals.has(o.who);
            expect(await attempt(() => account.connect(signers[o.who]).revoke(id))).to.equal(expectOk);
            if (expectOk) p!.approvals.delete(o.who);
          } else if (o.kind === "execute") {
            const id = pickId(o.pick);
            const p = model.proposals.get(id);
            const callSucceeds = p?.newThreshold === undefined || (p.newThreshold >= 1 && p.newThreshold <= 5);
            const expectOk =
              !!p &&
              p.status === "pending" &&
              p.epoch === model.epoch &&
              p.approvals.size >= model.threshold &&
              model.balance >= p.value &&
              callSucceeds;
            expect(await attempt(() => account.connect(signers[o.who]).execute(id))).to.equal(expectOk);
            if (expectOk) {
              p!.status = "executed";
              model.balance -= p!.value;
              if (p!.newThreshold !== undefined) {
                model.threshold = p!.newThreshold;
                model.epoch += 1;
              }
            }
          } else if (o.kind === "cancel") {
            const id = pickId(o.pick);
            const p = model.proposals.get(id);
            const expectOk = !!p && p.status === "pending" && p.proposer === o.who;
            expect(await attempt(() => account.connect(signers[o.who]).cancel(id))).to.equal(expectOk);
            if (expectOk) p!.status = "cancelled";
          } else {
            // Threshold change through governance by the first `threshold` signers.
            const quorum = signers.slice(0, model.threshold);
            const id = await proposeAndApprove(account, quorum[0], [await selfCall(account, "changeThreshold", [o.value])], quorum.slice(1));
            const valid = o.value >= 1 && o.value <= 5;
            expect(await attempt(() => account.connect(quorum[0]).execute(id))).to.equal(valid);
            model.proposals.set(id, {
              proposer: 0,
              value: 0n,
              approvals: new Set(quorum.map((_, i) => i)),
              status: valid ? "executed" : "pending",
              epoch: model.epoch,
              newThreshold: o.value,
            });
            if (valid) {
              model.threshold = o.value;
              model.epoch += 1;
            }
          }
          // Global invariants after every step.
          expect(await ethers.provider.getBalance(addr)).to.equal(model.balance);
          expect(Number(await account.threshold())).to.equal(model.threshold);
          for (const [id, p] of model.proposals) {
            const onChain = await account.proposal(id);
            expect(Number(onChain.status)).to.equal(p.status === "pending" ? 1 : p.status === "executed" ? 2 : 3);
          }
        }
      }),
      params(Math.max(10, Math.round(RUNS / 2))),
    );
  });
});
