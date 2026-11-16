import { artifacts, ethers } from "hardhat";
import type { Signer, TypedDataDomain } from "ethers";
import type {
  FreezeGuard,
  AITransactionGuard,
  LithoVaultAccount,
  LithoVaultFactory,
  LithoVaultLens,
  RecoveryGuard,
  SpendOracle,
  SignatureOracle,
  VaultImplementationRegistry,
} from "../typechain-types";

export const SignerType = { NONE: 0, KEY: 1, CONTRACT: 2, AGENT: 3, RECOVERY: 4 } as const;
export const ProposalState = {
  NONE: 0,
  PENDING: 1,
  QUEUED: 2,
  READY: 3,
  EXECUTED: 4,
  CANCELLED: 5,
  EXPIRED: 6,
  STALE: 7,
} as const;
export const AIMode = { OFF: 0, ADVISORY: 1, REQUIRED_REVIEW: 2, POLICY_GUARD: 3 } as const;
export const AIFailMode = { FAIL_CLOSED: 0, HUMAN_OVERRIDE: 1 } as const;

export const ZERO_HASH = ethers.ZeroHash;
export const NATIVE = ethers.ZeroAddress;
export const DAY = 24 * 60 * 60;

export type CallStruct = { target: string; value: bigint; data: string };

export async function deploySystem() {
  const freezeGuard = (await (await ethers.getContractFactory("FreezeGuard")).deploy()) as unknown as FreezeGuard;
  const aiGuard = (await (await ethers.getContractFactory("AITransactionGuard")).deploy(
    await freezeGuard.getAddress(),
  )) as unknown as AITransactionGuard;
  const recoveryGuard = (await (await ethers.getContractFactory("RecoveryGuard")).deploy()) as unknown as RecoveryGuard;
  const spendOracle = (await (await ethers.getContractFactory("SpendOracle")).deploy()) as unknown as SpendOracle;
  const signatureOracle = (await (
    await ethers.getContractFactory("SignatureOracle")
  ).deploy()) as unknown as SignatureOracle;
  const implementation = (await (await ethers.getContractFactory("LithoVaultAccount")).deploy(
    await aiGuard.getAddress(),
    await recoveryGuard.getAddress(),
    await spendOracle.getAddress(),
    await signatureOracle.getAddress(),
  )) as unknown as LithoVaultAccount;

  // Mirrors production: vaults are created pinned to the registry, and this release's
  // implementation is published so they can actually run it. A test that upgrades to a different
  // implementation must publish that one too, which is the behaviour being relied on.
  const [deployer] = await ethers.getSigners();
  const registry = (await (
    await ethers.getContractFactory("VaultImplementationRegistry")
  ).deploy(deployer!.address)) as unknown as VaultImplementationRegistry;
  await registry.publish(await implementation.getAddress(), "test");

  const factory = (await (await ethers.getContractFactory("LithoVaultFactory")).deploy(
    await implementation.getAddress(),
    await registry.getAddress(),
  )) as unknown as LithoVaultFactory;
  return { freezeGuard, aiGuard, recoveryGuard, spendOracle, signatureOracle, implementation, registry, factory };
}

export async function createAccount(
  factory: LithoVaultFactory,
  signers: string[],
  types: number[],
  threshold: number,
  minHuman = 1,
  salt = ethers.id("salt"),
  creator?: Signer,
): Promise<LithoVaultAccount> {
  const f = creator ? factory.connect(creator) : factory;
  const tx = await f.createAccount(signers, types, threshold, minHuman, salt);
  const receipt = await tx.wait();
  const log = receipt!.logs
    .map((l) => {
      try {
        return factory.interface.parseLog(l);
      } catch {
        return null;
      }
    })
    .find((l) => l?.name === "AccountCreated");
  return (await ethers.getContractAt("LithoVaultAccount", log!.args.account)) as unknown as LithoVaultAccount;
}

/** Standard fixture: 3 human KEY signers, 2-of-3, funded with 10 LITHO. */
export async function baseFixture() {
  const system = await deploySystem();
  const [deployer, alice, bob, carol, dave, eve, frank, grace] = await ethers.getSigners();
  const account = await createAccount(
    system.factory,
    [alice.address, bob.address, carol.address],
    [SignerType.KEY, SignerType.KEY, SignerType.KEY],
    2,
  );
  await deployer.sendTransaction({ to: await account.getAddress(), value: ethers.parseEther("10") });
  const recorder = await (await ethers.getContractFactory("CallRecorder")).deploy();
  const token = await (await ethers.getContractFactory("MockToken")).deploy();
  await token.mint(await account.getAddress(), ethers.parseEther("1000"));
  return { ...system, account, recorder, token, deployer, alice, bob, carol, dave, eve, frank, grace };
}

export function call(target: string, data = "0x", value = 0n): CallStruct {
  return { target, value, data };
}

export async function selfCall(account: LithoVaultAccount, fn: string, args: unknown[]): Promise<CallStruct> {
  return call(await account.getAddress(), account.interface.encodeFunctionData(fn as never, args as never));
}

/** Propose from `proposer`, approve with `approvers`, and return the proposal ID. */
export async function proposeAndApprove(
  account: LithoVaultAccount,
  proposer: Signer,
  calls: CallStruct[],
  approvers: Signer[] = [],
  opts: { validAfter?: bigint; validUntil?: bigint; metadataHash?: string } = {},
): Promise<bigint> {
  await (
    await account
      .connect(proposer)
      .propose(calls, opts.validAfter ?? 0n, opts.validUntil ?? 0n, opts.metadataHash ?? ZERO_HASH)
  ).wait();
  const id = await account.proposalCount();
  for (const a of approvers) await (await account.connect(a).approve(id)).wait();
  return id;
}

/** Run a self-call through the full lifecycle (propose, approve, wait timelock, execute). */
export async function govern(
  account: LithoVaultAccount,
  quorum: Signer[],
  fn: string,
  args: unknown[],
): Promise<bigint> {
  const id = await proposeAndApprove(account, quorum[0], [await selfCall(account, fn, args)], quorum.slice(1));
  const p = await account.proposal(id);
  const now = BigInt((await ethers.provider.getBlock("latest"))!.timestamp);
  if (p.executableAt > now) await ethers.provider.send("evm_increaseTime", [Number(p.executableAt - now)]);
  await (await account.connect(quorum[0]).execute(id)).wait();
  return id;
}

export async function governBatch(account: LithoVaultAccount, quorum: Signer[], calls: CallStruct[]): Promise<bigint> {
  const id = await proposeAndApprove(account, quorum[0], calls, quorum.slice(1));
  const p = await account.proposal(id);
  const now = BigInt((await ethers.provider.getBlock("latest"))!.timestamp);
  if (p.executableAt > now) await ethers.provider.send("evm_increaseTime", [Number(p.executableAt - now)]);
  await (await account.connect(quorum[0]).execute(id)).wait();
  return id;
}

export const APPROVAL_TYPES = {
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

export async function approvalDomain(account: LithoVaultAccount, chainId?: bigint): Promise<TypedDataDomain> {
  return {
    name: "LithoVault",
    version: "1",
    chainId: chainId ?? (await ethers.provider.getNetwork()).chainId,
    verifyingContract: await account.getAddress(),
  };
}

/** Sign a proposal approval exactly as a wallet would (eth_signTypedData_v4). */
export async function signApproval(signer: Signer, account: LithoVaultAccount, id: bigint, domainOverride?: Partial<TypedDataDomain>) {
  const p = await account.proposal(id);
  const calls = await account.proposalCalls(id);
  const domain = { ...(await approvalDomain(account)), ...domainOverride };
  return signer.signTypedData(domain, APPROVAL_TYPES, {
    proposalId: id,
    calls: calls.map((c) => ({ target: c.target, value: c.value, data: c.data })),
    metadataHash: p.metadataHash,
    executableAt: p.executableAt,
    validUntil: p.validUntil,
    configEpoch: p.configEpoch,
  });
}

/** Signature bundle sorted by signer address, as the contract requires. */
export async function signatureBundle(signers: Signer[], account: LithoVaultAccount, id: bigint) {
  const bundle = [];
  for (const s of signers) bundle.push({ signer: await s.getAddress(), signature: await signApproval(s, account, id) });
  return bundle.sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1));
}

export const ASSESSMENT_TYPES = {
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

export type Assessment = {
  riskScore: number;
  recommendation: number;
  issuedAt: bigint;
  expiresAt: bigint;
  reasonHash: string;
  receiptHash: string;
};

export async function now(): Promise<bigint> {
  return BigInt((await ethers.provider.getBlock("latest"))!.timestamp);
}

export async function makeAssessment(riskScore: number, ttl = 3600n, issuedOffset = 0n): Promise<Assessment> {
  const t = await now();
  return {
    riskScore,
    recommendation: riskScore >= 7500 ? 2 : riskScore >= 5000 ? 1 : 0,
    issuedAt: t - issuedOffset,
    expiresAt: t + ttl,
    reasonHash: ethers.id("reason"),
    receiptHash: ethers.id("provenance-receipt"),
  };
}

export async function signAssessment(
  attester: Signer,
  guard: AITransactionGuard,
  account: LithoVaultAccount,
  id: bigint,
  a: Assessment,
  overrides: { callsHash?: string; configEpoch?: bigint; account?: string } = {},
) {
  const p = await account.proposal(id);
  const domain = {
    name: "LithoVault AI Guard",
    version: "1",
    chainId: (await ethers.provider.getNetwork()).chainId,
    verifyingContract: await guard.getAddress(),
  };
  return attester.signTypedData(domain, ASSESSMENT_TYPES, {
    account: overrides.account ?? (await account.getAddress()),
    proposalId: id,
    callsHash: overrides.callsHash ?? p.callsHash,
    configEpoch: overrides.configEpoch ?? p.configEpoch,
    ...a,
  });
}

export async function increaseTime(seconds: number | bigint) {
  await ethers.provider.send("evm_increaseTime", [Number(seconds)]);
  await ethers.provider.send("evm_mine", []);
}

/** Decode a custom error name from raw revert data captured by a probe contract. */
export function errorName(iface: { parseError(data: string): { name: string } | null }, data: string): string {
  return iface.parseError(data)?.name ?? "unknown";
}

/** The stateless lens lives at a fixed test address (installed on demand, survives snapshots). */
const LENS_ADDRESS = "0x00000000000000000000000000000000004c656e";

export async function lens(): Promise<LithoVaultLens> {
  if ((await ethers.provider.getCode(LENS_ADDRESS)) === "0x") {
    const { deployedBytecode } = await artifacts.readArtifact("LithoVaultLens");
    await ethers.provider.send("hardhat_setCode", [LENS_ADDRESS, deployedBytecode]);
  }
  return (await ethers.getContractAt("LithoVaultLens", LENS_ADDRESS)) as unknown as LithoVaultLens;
}

export async function approvalStatus(account: LithoVaultAccount, id: bigint | number) {
  return (await lens()).approvalStatus(await account.getAddress(), id);
}

export async function proposalState(account: LithoVaultAccount, id: bigint | number) {
  return (await lens()).proposalState(await account.getAddress(), id);
}

export async function isSigner(account: LithoVaultAccount, who: string) {
  return (await account.signerType(who)) !== 0n;
}
