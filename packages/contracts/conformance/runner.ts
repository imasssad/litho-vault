/**
 * Executable LEP100-15 conformance runner (EVM profile).
 *
 * Each vector is data: a vault setup plus steps in a small JSON language (see README.md). The
 * runner plays every vector against a fresh deployment on the in-process Hardhat network, maps
 * every revert to its LEP100-15 error code (§70) and compares it with the vector's expectation.
 * The same vectors can be replayed by a native LithoVM runner once a production Lithic compiler
 * exists; only this interpreter is EVM-specific.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ethers, network } from "hardhat";
import type { BaseContract, Contract, Interface, Signer, TypedDataDomain } from "ethers";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Step = { op: string; expect?: string; [k: string]: Json | undefined };
export interface Vector {
  id: string;
  area: string;
  spec?: string;
  origin: "vendor" | "added";
  expected: string;
  assert: string;
  profile?: "evm" | "any";
  notApplicable?: string;
  setup?: { signers: [string, string][]; threshold: number; minHuman?: number; fund?: string };
  steps: Step[];
}

export interface Result {
  id: string;
  area: string;
  origin: string;
  expected: string;
  status: "pass" | "fail" | "n/a";
  detail: string;
}

const SIGNER_TYPE: Record<string, number> = { NONE: 0, KEY: 1, CONTRACT: 2, AGENT: 3, RECOVERY: 4 };
const STATE: Record<number, string> = { 0: "NONE", 1: "PENDING", 2: "QUEUED", 3: "READY", 4: "EXECUTED", 5: "CANCELLED", 6: "EXPIRED", 7: "STALE" };

/** Custom errors → LEP100-15 §70 codes. */
export const ERROR_CODES: Record<string, string[]> = {
  InvalidThreshold: ["LEP15_INVALID_THRESHOLD"],
  DuplicateSigner: ["LEP15_DUPLICATE_SIGNER"],
  InvalidSigner: ["LEP15_INVALID_SIGNER"],
  NotAuthorized: ["LEP15_NOT_SIGNER"],
  NotGuardian: ["LEP15_NOT_SIGNER"],
  InvalidCalls: ["LEP15_CALL_FAILED"],
  CallFailed: ["LEP15_CALL_FAILED"],
  AlreadyApproved: ["LEP15_DUPLICATE_APPROVAL"],
  UnsortedSignatures: ["LEP15_DUPLICATE_APPROVAL"],
  NotApproved: ["LEP15_NOT_APPROVED"],
  NotReady: ["LEP15_NOT_READY"],
  NotPending: ["LEP15_ALREADY_EXECUTED", "LEP15_CANCELLED"],
  ProposalNotFound: ["LEP15_PROPOSAL_NOT_FOUND"],
  ProposalExpired: ["LEP15_EXPIRED"],
  InvalidValidity: ["LEP15_EXPIRED"],
  StaleProposal: ["LEP15_STALE_CONFIGURATION"],
  TimelockActive: ["LEP15_TIMELOCK_ACTIVE"],
  RecoveryNotReady: ["LEP15_TIMELOCK_ACTIVE"],
  InvalidSignature: ["LEP15_INVALID_SIGNATURE"],
  OnlySelf: ["LEP15_POLICY_VIOLATION"],
  TargetDenied: ["LEP15_POLICY_VIOLATION"],
  TargetNotAllowed: ["LEP15_POLICY_VIOLATION"],
  TxLimitExceeded: ["LEP15_POLICY_VIOLATION"],
  BudgetExceeded: ["LEP15_POLICY_VIOLATION"],
  RecoveryDisabled: ["LEP15_POLICY_VIOLATION"],
  AccountFrozen: ["LEP15_FROZEN"],
  FreezeDisabled: ["LEP15_POLICY_VIOLATION"],
  InvalidFreezeConfig: ["LEP15_POLICY_VIOLATION"],
  AlreadyFrozen: ["LEP15_POLICY_VIOLATION"],
  FreezeCooldown: ["LEP15_POLICY_VIOLATION"],
  NotHumanSigner: ["LEP15_NOT_SIGNER"],
  AlreadyVoted: ["LEP15_DUPLICATE_APPROVAL"],
  InvalidDelay: ["LEP15_POLICY_VIOLATION"],
  InvalidRecoveryConfig: ["LEP15_POLICY_VIOLATION"],
  InvalidRecoveryTarget: ["LEP15_POLICY_VIOLATION"],
  RecoveryNotOpen: ["LEP15_EXPIRED", "LEP15_STALE_CONFIGURATION", "LEP15_CANCELLED", "LEP15_ALREADY_EXECUTED"],
  AgentNotAuthorized: ["LEP15_AGENT_NOT_AUTHORIZED"],
  AgentTargetNotAllowed: ["LEP15_AGENT_NOT_AUTHORIZED"],
  AgentSelectorNotAllowed: ["LEP15_AGENT_NOT_AUTHORIZED"],
  AgentCannotCallSelf: ["LEP15_AGENT_NOT_AUTHORIZED"],
  NotAgent: ["LEP15_AGENT_NOT_AUTHORIZED"],
  AgentLimitExceeded: ["LEP15_AGENT_LIMIT_EXCEEDED"],
  UndeclaredOutflow: ["LEP15_AGENT_LIMIT_EXCEEDED"],
  AIAssessmentRequired: ["LEP15_AI_REQUIRED", "LEP15_AI_ASSESSMENT_EXPIRED"],
  AIRiskTooHigh: ["LEP15_AI_RISK_EXCEEDED"],
  AssessmentExpired: ["LEP15_AI_ASSESSMENT_EXPIRED"],
  InvalidAssessment: ["LEP15_AI_RECEIPT_INVALID"],
  InvalidAttesterSignature: ["LEP15_AI_RECEIPT_INVALID"],
  StaleAssessment: ["LEP15_AI_RECEIPT_INVALID"],
  ProposalNotOpen: ["LEP15_EXPIRED", "LEP15_STALE_CONFIGURATION", "LEP15_ALREADY_EXECUTED"],
  AIDisabled: ["LEP15_POLICY_VIOLATION"],
  Reentrancy: ["LEP15_REENTRANCY"],
};

const ACTORS = ["deployer", "alice", "bob", "carol", "dave", "erin", "frank", "grace", "agent", "agent2", "g1", "g2", "g3", "attester", "outsider", "recipient"];

class Failure extends Error {}

let vaultCounter = 0;

interface System {
  freezeGuard: Contract;
  aiGuard: Contract;
  recoveryGuard: Contract;
  spendOracle: Contract;
  signatureOracle: Contract;
  registry: Contract;
  factory: Contract;
  implementation: Contract;
  lens: Contract;
  recorder: Contract;
  token: Contract;
  token1363: Contract;
  contractSigner: Contract;
  interfaces: Interface[];
}

export async function deployConformanceSystem(): Promise<System> {
  const f = (name: string) => ethers.getContractFactory(name);
  const d = async (name: string, args: unknown[] = []) => {
    const c = await (await f(name)).deploy(...args);
    await c.waitForDeployment();
    return c as unknown as Contract;
  };
  const signers = await ethers.getSigners();
  const freezeGuard = await d("FreezeGuard");
  const aiGuard = await d("AITransactionGuard", [await freezeGuard.getAddress()]);
  const recoveryGuard = await d("RecoveryGuard");
  const spendOracle = await d("SpendOracle");
  const signatureOracle = await d("SignatureOracle");
  const implementation = await d("LithoVaultAccount", [
    await aiGuard.getAddress(),
    await recoveryGuard.getAddress(),
    await spendOracle.getAddress(),
    await signatureOracle.getAddress(),
  ]);
  const registry = await d("VaultImplementationRegistry", [signers[0]!.address]);
  await (await registry.publish!(await implementation.getAddress(), "conformance")).wait();
  const factory = await d("LithoVaultFactory", [await implementation.getAddress(), await registry.getAddress()]);
  const lens = await d("LithoVaultLens");
  const recorder = await d("CallRecorder");
  const token = await d("MockToken");
  const token1363 = await d("MockToken1363");
  const contractSigner = await d("MockContractSigner", [signers[ACTORS.indexOf("dave")]!.address]);
  return {
    freezeGuard,
    aiGuard,
    recoveryGuard,
    spendOracle,
    signatureOracle,
    registry,
    factory,
    implementation,
    lens,
    recorder,
    token,
    token1363,
    contractSigner,
    interfaces: [implementation.interface, aiGuard.interface, recoveryGuard.interface, freezeGuard.interface, factory.interface, recorder.interface],
  };
}

/** Decodes revert data; a CallFailed from a configuration self-call is unwrapped to its cause. */
function decodeRevert(sys: System, data: string): string | null {
  for (const iface of sys.interfaces) {
    try {
      const parsed = iface.parseError(data);
      if (!parsed) continue;
      if (parsed.name === "CallFailed" && typeof parsed.args[1] === "string" && parsed.args[1].length >= 10) {
        const inner = decodeRevert(sys, parsed.args[1]);
        return inner && ERROR_CODES[inner] ? inner : "CallFailed";
      }
      return parsed.name;
    } catch {
      // next interface
    }
  }
  return null;
}

function errorName(sys: System, error: unknown): string | null {
  const e = error as { data?: string; error?: { data?: string }; message?: string };
  const data = [e?.data, e?.error?.data, /return data: (0x[0-9a-fA-F]+)/.exec(e?.message ?? "")?.[1]].find((d) => typeof d === "string");
  if (typeof data === "string" && data.length >= 10) {
    const name = decodeRevert(sys, data);
    if (name) return name;
    if (data.startsWith("0x08c379a0")) return "Error";
  }
  const match = /reverted with custom error '(\w+)\(/.exec(e?.message ?? "");
  return match ? match[1]! : null;
}

class Context {
  vars = new Map<string, unknown>();
  vault!: Contract;
  actors = new Map<string, Signer>();

  constructor(readonly sys: System) {}

  async init(v: Vector) {
    const all = await ethers.getSigners();
    ACTORS.forEach((name, i) => this.actors.set(name, all[i]!));
    if (!v.setup) return;
    const addresses = await Promise.all(v.setup.signers.map(([name]) => this.address(name)));
    const types = v.setup.signers.map(([, t]) => SIGNER_TYPE[t]!);
    const tx = await this.sys.factory.getFunction("createAccount")(addresses, types, v.setup.threshold, v.setup.minHuman ?? 1, ethers.id(`${v.id}:${vaultCounter++}`));
    const receipt = await tx.wait();
    const created = receipt!.logs.map((l: { topics: string[]; data: string }) => {
      try {
        return this.sys.factory.interface.parseLog(l);
      } catch {
        return null;
      }
    }).find((l: { name?: string } | null) => l?.name === "AccountCreated");
    this.vault = (await ethers.getContractAt("LithoVaultAccount", created!.args.account)) as unknown as Contract;
    if (v.setup.fund) await (await this.actor("deployer").sendTransaction({ to: await this.vault.getAddress(), value: ethers.parseEther(v.setup.fund) })).wait();
  }

  actor(name: string): Signer {
    const s = this.actors.get(name);
    if (!s) throw new Failure(`Unknown actor ${name}`);
    return s;
  }

  async address(ref: string): Promise<string> {
    if (ref.startsWith("0x")) return ref;
    if (ref === "@vault") return this.vault.getAddress();
    if (ref === "@zero") return ethers.ZeroAddress;
    if (ref.startsWith("@")) {
      const c = (this.sys as unknown as Record<string, BaseContract>)[ref.slice(1)];
      if (!c) throw new Failure(`Unknown contract ${ref}`);
      return c.getAddress();
    }
    return this.actor(ref).getAddress();
  }

  resolve(value: Json | undefined): unknown {
    if (typeof value === "string" && value.startsWith("$")) {
      if (!this.vars.has(value.slice(1))) throw new Failure(`Unknown variable ${value}`);
      return this.vars.get(value.slice(1));
    }
    return value;
  }

  amount(v: Json | undefined): bigint {
    if (v === undefined || v === null) return 0n;
    const s = String(v);
    return s.startsWith("wei:") ? BigInt(s.slice(4)) : ethers.parseEther(s);
  }

  async time(v: Json | undefined): Promise<bigint> {
    if (v === undefined || v === null || v === 0) return 0n;
    const s = String(v);
    const now = BigInt((await ethers.provider.getBlock("latest"))!.timestamp);
    return s.startsWith("+") ? now + BigInt(s.slice(1)) : BigInt(s);
  }

  /** Builds one Call from the vector notation. */
  async call(spec: { [k: string]: Json }): Promise<{ target: string; value: bigint; data: string }> {
    if (spec.admin) {
      const args = await Promise.all(((spec.args as Json[]) ?? []).map((a) => this.arg(a)));
      return { target: await this.vault.getAddress(), value: 0n, data: this.vault.interface.encodeFunctionData(String(spec.admin), args) };
    }
    if (spec.transfer) {
      const [to, amount] = spec.transfer as [string, string];
      const token = this.sys.token;
      return { target: await this.address(String(spec.token ?? "@token")), value: 0n, data: token.interface.encodeFunctionData("transfer", [await this.address(to), this.amount(amount)]) };
    }
    const target = await this.address(String(spec.to));
    let data = String(spec.data ?? "0x");
    if (spec.fn) {
      const iface = new ethers.Interface([`function ${String(spec.fn)}`]);
      const fnName = String(spec.fn).split("(")[0]!;
      data = iface.encodeFunctionData(fnName, await Promise.all(((spec.args as Json[]) ?? []).map((a) => this.arg(a))));
    }
    return { target, value: this.amount(spec.value), data };
  }

  async arg(a: Json): Promise<unknown> {
    const r = this.resolve(a);
    if (typeof r === "string" && (r.startsWith("@") || ACTORS.includes(r))) return this.address(r);
    if (typeof r === "string" && r.startsWith("type:")) return SIGNER_TYPE[r.slice(5)];
    if (typeof r === "string" && r.startsWith("ether:")) return ethers.parseEther(r.slice(6));
    if (typeof r === "string" && r.startsWith("selector:")) return this.vault.interface.getFunction(r.slice(9))!.selector;
    if (typeof r === "string" && r.startsWith("sig:")) return ethers.id(r.slice(4)).slice(0, 10);
    if (Array.isArray(r)) return Promise.all(r.map((x) => this.arg(x)));
    if (r && typeof r === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) out[k] = await this.arg(v as Json);
      return out;
    }
    return r;
  }

  async digestOf(id: bigint, domain: Partial<TypedDataDomain> = {}, override: Record<string, unknown> = {}) {
    const p = await this.vault.getFunction("proposal")(id);
    const calls = await this.vault.getFunction("proposalCalls")(id);
    const { chainId } = await ethers.provider.getNetwork();
    const d: TypedDataDomain = { name: "LithoVault", version: "1", chainId, verifyingContract: await this.vault.getAddress(), ...domain };
    const types = {
      Approval: [
        { name: "proposalId", type: "uint256" },
        { name: "calls", type: "Call[]" },
        { name: "metadataHash", type: "bytes32" },
        { name: "executableAt", type: "uint64" },
        { name: "validUntil", type: "uint64" },
        { name: "configEpoch", type: "uint64" },
      ],
      Call: [
        { name: "target", type: "address" },
        { name: "value", type: "uint256" },
        { name: "data", type: "bytes" },
      ],
    };
    const message = {
      proposalId: id,
      calls: calls.map((c: { target: string; value: bigint; data: string }) => ({ target: c.target, value: c.value, data: c.data })),
      metadataHash: p.metadataHash,
      executableAt: p.executableAt,
      validUntil: p.validUntil,
      configEpoch: p.configEpoch,
      ...override,
    };
    return { domain: d, types, message };
  }
}

async function runStep(ctx: Context, step: Step): Promise<void> {
  const as = step.as ? ctx.actor(String(step.as)) : ctx.actor("alice");
  const v = () => ctx.vault.connect(as) as Contract;
  const id = () => BigInt(ctx.resolve(step.proposal) as bigint | number | string);
  const sys = ctx.sys;
  switch (step.op) {
    case "propose": {
      const calls = await Promise.all(((step.calls as { [k: string]: Json }[]) ?? []).map((c) => ctx.call(c)));
      const tx = await v().getFunction("propose")(calls, await ctx.time(step.validAfter), await ctx.time(step.validUntil), step.metadata ? ethers.id(String(step.metadata)) : ethers.ZeroHash);
      await tx.wait();
      if (step.save) ctx.vars.set(String(step.save), await ctx.vault.getFunction("proposalCount")());
      return;
    }
    case "approve":
      return void (await (await v().getFunction("approve")(id())).wait());
    case "revoke":
      return void (await (await v().getFunction("revoke")(id())).wait());
    case "cancel":
      return void (await (await v().getFunction("cancel")(id())).wait());
    case "execute":
      return void (await (await v().getFunction("execute")(id())).wait());
    case "adminDirect": {
      const args = await Promise.all(((step.args as Json[]) ?? []).map((a) => ctx.arg(a)));
      return void (await (await v().getFunction(String(step.fn))(...args)).wait());
    }
    case "govern": {
      // Propose a batch of calls, approve with `approvers`, wait out any timelock and execute.
      const calls = await Promise.all(((step.calls as { [k: string]: Json }[]) ?? []).map((c) => ctx.call(c)));
      await (await v().getFunction("propose")(calls, 0, 0, ethers.ZeroHash)).wait();
      const pid = await ctx.vault.getFunction("proposalCount")();
      for (const who of (step.approvers as string[]) ?? []) await (await (ctx.vault.connect(ctx.actor(who)) as Contract).getFunction("approve")(pid)).wait();
      const p = await ctx.vault.getFunction("proposal")(pid);
      const now = BigInt((await ethers.provider.getBlock("latest"))!.timestamp);
      if (p.executableAt > now) await network.provider.send("evm_increaseTime", [Number(p.executableAt - now) + 1]);
      await (await v().getFunction("execute")(pid)).wait();
      if (step.save) ctx.vars.set(String(step.save), pid);
      return;
    }
    case "sign": {
      const signer = ctx.actor(String(step.as));
      const domain: Partial<TypedDataDomain> = {};
      if (step.chainId !== undefined) domain.chainId = BigInt(step.chainId as number);
      if (step.verifyingContract) domain.verifyingContract = await ctx.address(String(step.verifyingContract));
      const t = await ctx.digestOf(id(), domain);
      const signature = await signer.signTypedData(t.domain, t.types, t.message);
      ctx.vars.set(String(step.save), { signer: String(step.signerOverride ? await ctx.address(String(step.signerOverride)) : await signer.getAddress()), signature });
      return;
    }
    case "approveWithSignatures":
    case "executeWithSignatures": {
      let sigs = ((step.signatures as string[]) ?? []).map((s) => ctx.resolve(s) as { signer: string; signature: string });
      if (!step.unsorted) sigs = [...sigs].sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1));
      return void (await (await v().getFunction(step.op)(id(), sigs)).wait());
    }
    case "time":
      await network.provider.send("evm_increaseTime", [Number(step.advance)]);
      await network.provider.send("evm_mine", []);
      return;
    case "mint":
      return void (await (await (sys as unknown as Record<string, Contract>)[String(step.token ?? "token").replace("@", "")]!.getFunction("mint")(await ctx.address(String(step.to)), ctx.amount(step.amount as Json))).wait());
    case "expectState": {
      const state = STATE[Number(await sys.lens.getFunction("proposalState")(await ctx.vault.getAddress(), id()))];
      if (state !== step.state) throw new Failure(`state is ${state}, expected ${String(step.state)}`);
      return;
    }
    case "expectApprovals": {
      const s = await sys.lens.getFunction("approvalStatus")(await ctx.vault.getAddress(), id());
      if (step.humans !== undefined && BigInt(s.humanApprovals) !== BigInt(step.humans as number)) throw new Failure(`humans ${s.humanApprovals} ≠ ${String(step.humans)}`);
      if (step.agents !== undefined && BigInt(s.agentApprovals) !== BigInt(step.agents as number)) throw new Failure(`agents ${s.agentApprovals} ≠ ${String(step.agents)}`);
      if (step.required !== undefined && BigInt(s.requiredApprovals) !== BigInt(step.required as number)) throw new Failure(`required ${s.requiredApprovals} ≠ ${String(step.required)}`);
      return;
    }
    case "expectThreshold": {
      const t = await ctx.vault.getFunction("threshold")();
      if (BigInt(t) !== BigInt(step.threshold as number)) throw new Failure(`threshold ${t} ≠ ${String(step.threshold)}`);
      return;
    }
    case "expectSigner": {
      const t = Number(await ctx.vault.getFunction("signerType")(await ctx.address(String(step.who))));
      const want = SIGNER_TYPE[String(step.type)];
      if (t !== want) throw new Failure(`${String(step.who)} has type ${t}, expected ${want}`);
      return;
    }
    case "expectSignerCount": {
      const [signers] = await ctx.vault.getFunction("getSigners")();
      if (signers.length !== Number(step.count)) throw new Failure(`${signers.length} signers, expected ${String(step.count)}`);
      return;
    }
    case "expectBalance": {
      const who = await ctx.address(String(step.of));
      const bal = step.token ? await (sys as unknown as Record<string, Contract>)[String(step.token).replace("@", "")]!.getFunction("balanceOf")(who) : await ethers.provider.getBalance(who);
      if (BigInt(bal) !== ctx.amount(step.equals as Json)) throw new Failure(`balance ${bal} ≠ ${String(step.equals)}`);
      return;
    }
    case "expectRecorderCount": {
      const c = await sys.recorder.getFunction("count")();
      if (BigInt(c) !== BigInt(step.count as number)) throw new Failure(`recorder count ${c} ≠ ${String(step.count)}`);
      return;
    }
    case "expectProposalCount": {
      const c = await ctx.vault.getFunction("proposalCount")();
      if (BigInt(c) !== BigInt(step.count as number)) throw new Failure(`proposalCount ${c} ≠ ${String(step.count)}`);
      return;
    }
    case "expectDigestChanges": {
      // The on-chain digest must equal a wallet's EIP-712 digest, and any mutation must change it.
      const base = await ctx.digestOf(id());
      const onchain = await ctx.vault.getFunction("approvalDigest")(id());
      if (ethers.TypedDataEncoder.hash(base.domain, base.types, base.message) !== onchain) throw new Failure("wallet digest ≠ on-chain digest");
      const mutated = await ctx.digestOf(
        id(),
        step.mutate === "chain" ? { chainId: 1n } : step.mutate === "account" ? { verifyingContract: await ctx.address("@recorder") } : {},
        step.mutate === "calls"
          ? { calls: [{ target: await ctx.address("@recorder"), value: 1n, data: "0x" }] }
          : step.mutate === "epoch"
            ? { configEpoch: BigInt(base.message.configEpoch as bigint) + 1n }
            : step.mutate === "validity"
              ? { validUntil: 12345n }
              : step.mutate === "metadata"
                ? { metadataHash: ethers.id("other") }
                : step.mutate === "id"
                  ? { proposalId: id() + 1n }
                  : {},
      );
      if (ethers.TypedDataEncoder.hash(mutated.domain, mutated.types, mutated.message) === onchain) throw new Failure(`digest unchanged after mutating ${String(step.mutate)}`);
      return;
    }
    case "expectNoDelegatecall": {
      const code = ethers.getBytes(await ethers.provider.getCode(await sys.implementation.getAddress()));
      for (let i = 0; i < code.length; i++) {
        const op = code[i]!;
        if (op >= 0x60 && op <= 0x7f) {
          i += op - 0x5f;
          continue;
        }
        if (op === 0xfe) break;
        if (op === 0xf4 || op === 0xf2 || op === 0xff) throw new Failure(`forbidden opcode 0x${op.toString(16)}`);
      }
      return;
    }
    case "setAgentEnvelope": {
      // Convenience: agent permission + allowed target + selector + asset limit in one governed batch.
      const agent = String(step.agent ?? "agent");
      const perm = {
        enabled: true,
        canPropose: step.canPropose ?? true,
        canApprove: step.canApprove ?? true,
        canExecute: step.canExecute ?? true,
        requireAIAssessment: step.requireAI ?? false,
        minHumanCosigners: step.minHumanCosigners ?? 0,
        maxTxPerDay: step.maxTxPerDay ?? 0,
        validAfter: 0,
        validUntil: String(await ctx.time(step.validUntil)),
      };
      const calls: { [k: string]: Json }[] = [{ admin: "setAgentPermission", args: [agent, perm as unknown as Json] }];
      // Level 2: the vectors' agents call ordinary contract methods, which the vault cannot
      // account for, so an envelope that only allowed accountable calls would refuse them. The
      // allowlist itself is still what the vectors test; the level says what it carries.
      for (const t of (step.targets as string[]) ?? []) calls.push({ admin: "setAgentTarget", args: [agent, t, 2] });
      for (const s of (step.selectors as string[]) ?? []) calls.push({ admin: "setAgentSelector", args: [agent, s, true] });
      for (const [asset, perTx, perDay] of (step.limits as [string, string, string][]) ?? []) {
        calls.push({ admin: "setAgentAssetLimit", args: [agent, asset, `ether:${perTx}`, `ether:${perDay}`] });
      }
      return runStep(ctx, { op: "govern", as: step.as ?? "alice", approvers: step.approvers ?? [], calls: calls as Json });
    }
    case "assess": {
      // Record an AI assessment signed by `signer` (default: the configured attester).
      const pid = id();
      const p = await ctx.vault.getFunction("proposal")(pid);
      const now = BigInt((await ethers.provider.getBlock("latest"))!.timestamp);
      const reasons = JSON.stringify(step.reasons ?? ["test"]);
      const receipt = { model: "conformance", proposalId: pid.toString(), risk: step.risk, reasons };
      const a = {
        riskScore: Number(step.risk ?? 0),
        recommendation: Number(step.recommendation ?? 0),
        issuedAt: now - BigInt((step.issuedAgo as number | undefined) ?? 0),
        expiresAt: now + BigInt((step.expiresIn as number | undefined) ?? 3600),
        reasonHash: ethers.id(reasons),
        receiptHash: ethers.id(JSON.stringify(receipt)),
      };
      const vault = await ctx.vault.getAddress();
      const { chainId } = await ethers.provider.getNetwork();
      const domain = { name: "LithoVault AI Guard", version: "1", chainId, verifyingContract: await sys.aiGuard.getAddress() };
      const types = {
        Assessment: [
          { name: "account", type: "address" },
          { name: "proposalId", type: "uint256" },
          { name: "callsHash", type: "bytes32" },
          { name: "configEpoch", type: "uint64" },
          { name: "riskScore", type: "uint16" },
          { name: "recommendation", type: "uint8" },
          { name: "reasonHash", type: "bytes32" },
          { name: "receiptHash", type: "bytes32" },
          { name: "issuedAt", type: "uint64" },
          { name: "expiresAt", type: "uint64" },
        ],
      };
      const message = { account: vault, proposalId: pid, callsHash: step.tamperCalls ? ethers.id("x") : p.callsHash, configEpoch: p.configEpoch, ...a };
      const signature = await ctx.actor(String(step.signer ?? "attester")).signTypedData(domain, types, message);
      const submitted = step.tamperScore ? { ...a, riskScore: Number(step.tamperScore) } : a;
      await (await (sys.aiGuard.connect(as) as Contract).getFunction("recordAssessment")(vault, pid, submitted, signature)).wait();
      ctx.vars.set("receipt", { receipt, receiptHash: a.receiptHash });
      return;
    }
    case "expectReceipt": {
      // Provenance: the stored receipt hash must match the receipt; a tampered receipt must not.
      const stored = await sys.aiGuard.getFunction("assessmentOf")(await ctx.vault.getAddress(), id());
      const { receipt } = ctx.vars.get("receipt") as { receipt: Record<string, unknown> };
      const hash = ethers.id(JSON.stringify(step.tamper ? { ...receipt, risk: 0 } : receipt));
      const matches = hash === stored.receiptHash;
      if (step.tamper ? matches : !matches) throw new Failure(step.tamper ? "tampered receipt still matches" : "receipt does not match the on-chain hash");
      return;
    }
    case "recoveryPropose": {
      const g = sys.recoveryGuard.connect(as) as Contract;
      await (await g.getFunction("proposeRecovery")(await ctx.vault.getAddress(), await ctx.address(String(step.old)), await ctx.address(String(step.new)))).wait();
      ctx.vars.set(String(step.save ?? "request"), await sys.recoveryGuard.getFunction("recoveryCount")(await ctx.vault.getAddress()));
      return;
    }
    case "freezeVote":
      return void (await (await (sys.freezeGuard.connect(as) as Contract).getFunction("freeze")(await ctx.vault.getAddress())).wait());
    case "expectFrozen": {
      const frozen = await sys.freezeGuard.getFunction("isFrozen")(await ctx.vault.getAddress());
      if (frozen !== Boolean(step.frozen)) throw new Failure(`frozen is ${frozen}, expected ${String(step.frozen)}`);
      return;
    }
    case "recoveryApprove":
      return void (await (await (sys.recoveryGuard.connect(as) as Contract).getFunction("approveRecovery")(await ctx.vault.getAddress(), BigInt(ctx.resolve(step.request) as bigint))).wait());
    case "recoveryExecute":
      return void (await (await (sys.recoveryGuard.connect(as) as Contract).getFunction("executeRecovery")(await ctx.vault.getAddress(), BigInt(ctx.resolve(step.request) as bigint))).wait());
    case "createVault": {
      // Initialization vectors: create another vault with arbitrary parameters.
      const addresses = await Promise.all((step.signers as [string, string][]).map(([n]) => ctx.address(n)));
      const types = (step.signers as [string, string][]).map(([, t]) => SIGNER_TYPE[t]!);
      await (await (sys.factory.connect(as) as Contract).getFunction("createAccount")(addresses, types, step.threshold, step.minHuman ?? 1, ethers.id(`x${Math.random()}`))).wait();
      return;
    }
    case "predictMatchesCreate": {
      const signers = [await ctx.address("alice"), await ctx.address("bob")];
      const salt = ethers.id("predict");
      const creator = await ctx.address("carol");
      const predicted = await sys.factory.getFunction("predictAddress")(creator, signers, [1, 1], 1, 1, salt);
      const tx = await (sys.factory.connect(ctx.actor("carol")) as Contract).getFunction("createAccount")(signers, [1, 1], 1, 1, salt);
      const r = await tx.wait();
      const log = r!.logs.map((l: { topics: string[]; data: string }) => sys.factory.interface.parseLog(l)).find((l: { name?: string } | null) => l?.name === "AccountCreated");
      if (log!.args.account !== predicted) throw new Failure("predicted address differs from created address");
      return;
    }
    default:
      throw new Failure(`Unknown op ${step.op}`);
  }
}

export async function runVector(sys: System, v: Vector): Promise<Result> {
  const base = { id: v.id, area: v.area, origin: v.origin, expected: v.expected };
  if (v.notApplicable) return { ...base, status: "n/a", detail: v.notApplicable };
  const ctx = new Context(sys);
  try {
    await ctx.init(v);
  } catch (error) {
    return { ...base, status: "fail", detail: `setup failed: ${errorName(sys, error) ?? (error as Error).message.slice(0, 200)}` };
  }
  for (let i = 0; i < v.steps.length; i++) {
    const step = v.steps[i]!;
    const expect = step.expect ?? "PASS";
    try {
      await runStep(ctx, step);
      if (expect !== "PASS") return { ...base, status: "fail", detail: `step ${i + 1} (${step.op}) succeeded, expected ${expect}` };
    } catch (error) {
      if (error instanceof Failure) return { ...base, status: "fail", detail: `step ${i + 1} (${step.op}): ${error.message}` };
      const name = errorName(sys, error);
      const codes = name ? ERROR_CODES[name] ?? [`(unmapped ${name})`] : [`(no revert reason: ${(error as Error).message.slice(0, 160)})`];
      if (expect === "PASS") return { ...base, status: "fail", detail: `step ${i + 1} (${step.op}) reverted with ${name ?? (error as Error).message.slice(0, 160)}` };
      if (!codes.includes(expect)) return { ...base, status: "fail", detail: `step ${i + 1} (${step.op}) reverted with ${name} → ${codes.join("/")}, expected ${expect}` };
    }
  }
  return { ...base, status: "pass", detail: v.assert };
}

export async function runAll(vectorsFile: string, reportDir: string) {
  const suite = JSON.parse(await readFile(vectorsFile, "utf8")) as { standard: string; version: string; profile: string; vectors: Vector[] };
  const sys = await deployConformanceSystem();
  const snapshot = await network.provider.send("evm_snapshot", []);
  const results: Result[] = [];
  let snap = snapshot as string;
  for (const v of suite.vectors) {
    results.push(await runVector(sys, v));
    await network.provider.send("evm_revert", [snap]);
    snap = await network.provider.send("evm_snapshot", []);
  }
  const counts = { pass: 0, fail: 0, "n/a": 0 };
  for (const r of results) counts[r.status]++;
  const areas = [...new Set(results.map((r) => r.area))];
  await mkdir(reportDir, { recursive: true });
  const report = { standard: suite.standard, version: suite.version, profile: suite.profile, generatedAt: new Date().toISOString(), counts, results };
  await writeFile(path.join(reportDir, "conformance.json"), `${JSON.stringify(report, null, 2)}\n`);
  let md = `# ${suite.standard} conformance report (${suite.profile} profile)\n\n`;
  md += `${counts.pass} passed, ${counts.fail} failed, ${counts["n/a"]} not applicable, ${results.length} vectors.\n\n`;
  for (const area of areas) {
    md += `## ${area}\n\n| Vector | Origin | Expected | Result | Detail |\n|---|---|---|---|---|\n`;
    for (const r of results.filter((x) => x.area === area)) {
      md += `| \`${r.id}\` | ${r.origin} | ${r.expected} | ${r.status === "pass" ? "✅ pass" : r.status === "fail" ? "❌ FAIL" : "➖ n/a"} | ${r.detail.replace(/\|/g, "\\|")} |\n`;
    }
    md += "\n";
  }
  await writeFile(path.join(reportDir, "conformance.md"), md);
  return report;
}
