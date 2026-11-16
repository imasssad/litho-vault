import {
  Contract,
  getAddress,
  hexlify,
  randomBytes,
  type ContractTransactionReceipt,
  type ContractTransactionResponse,
  type Provider,
  type Signer,
} from "ethers";
import { LithoVaultFactoryAbi, factoryInterface } from "./abi";
import { displayAccount, parseAddress, requireAddress } from "./address";
import { knownDeployments } from "./chains";
import { MAX_SIGNERS, SignerType, isHumanSigner } from "./constants";
import type { Address, CreateVaultConfig, Hex, SignerInfo } from "./types";

export interface VaultCreatedEvent {
  account: Address;
  creator: Address;
  salt: Hex;
  signers: SignerInfo[];
  threshold: bigint;
  minHumanApprovals: bigint;
  blockNumber: number;
  transactionHash: Hex;
}

/** Checks a configuration against the vault's invariants before sending it. */
export function validateVaultConfig(config: CreateVaultConfig): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  let humans = 0;
  let guardians = 0;
  if (config.signers.length === 0) errors.push("Add at least one signer");
  if (config.signers.length > MAX_SIGNERS) errors.push(`At most ${MAX_SIGNERS} signers`);
  for (const s of config.signers) {
    // The same account typed as litho1… and as 0x… is still one signer.
    const parsed = parseAddress(s.address);
    if (!parsed) errors.push(`${s.address} is not a valid address`);
    const key = (parsed ?? s.address).toLowerCase();
    if (seen.has(key)) errors.push(`${displayAccount(s.address)} is listed twice`);
    seen.add(key);
    if (s.type === SignerType.NONE) errors.push(`${displayAccount(s.address)} has no signer type`);
    if (isHumanSigner(s.type)) humans++;
    if (s.type === SignerType.RECOVERY) guardians++;
  }
  const threshold = Number(config.threshold);
  const minHuman = Number(config.minHumanApprovals);
  if (humans === 0) errors.push("At least one human signer (Key or Contract) is required");
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > humans) errors.push(`Threshold must be between 1 and ${humans} (the number of human signers)`);
  if (!Number.isInteger(minHuman) || minHuman < 1 || minHuman > threshold) errors.push("Minimum human approvals must be between 1 and the threshold");
  void guardians;
  return errors;
}

export function randomSalt(): Hex {
  return hexlify(randomBytes(32));
}

function parseCreated(log: { topics: readonly string[]; data: string; blockNumber: number; transactionHash: string }): VaultCreatedEvent | null {
  try {
    const parsed = factoryInterface.parseLog(log);
    if (parsed?.name !== "AccountCreated") return null;
    const signers = (parsed.args.signers as string[]).map((a, i) => ({
      address: getAddress(a),
      type: Number(parsed.args.signerTypes[i]) as SignerType,
    }));
    return {
      account: getAddress(parsed.args.account),
      creator: getAddress(parsed.args.creator),
      salt: parsed.args.salt,
      signers,
      threshold: BigInt(parsed.args.threshold),
      minHumanApprovals: BigInt(parsed.args.minHumanApprovals),
      blockNumber: log.blockNumber,
      transactionHash: log.transactionHash,
    };
  } catch {
    return null;
  }
}

/** Client for the deterministic vault factory. */
/**
 * Which of this chain's published factories created a vault, or null if none did.
 *
 * Asking only the current factory is wrong once a version has been released: the contracts have no
 * upgrade path, so existing vaults stay with the factory that made them, and a vault from the
 * previous one would be reported as having unknown provenance. Every published factory is asked,
 * newest first, because a vault made by any of them is audited code we deployed.
 */
export async function creatingFactory(
  vault: string,
  chainId: number,
  provider: Provider,
): Promise<Address | null> {
  const address = requireAddress(vault, "vault");
  for (const deployment of knownDeployments(chainId)) {
    const factory = new VaultFactory(deployment.factory, provider);
    try {
      if (await factory.isAccount(address)) return factory.address;
    } catch {
      // A factory that cannot be read (wrong chain, RPC trouble) is not an answer either way;
      // try the others rather than report "unknown" on one failed call.
    }
  }
  return null;
}

export class VaultFactory {
  readonly address: Address;
  private readonly read: Contract;

  constructor(
    address: string,
    private readonly provider: Provider,
    private readonly signer?: Signer,
  ) {
    this.address = requireAddress(address, "factory");
    this.read = new Contract(this.address, LithoVaultFactoryAbi as unknown as string, provider);
  }

  withSigner(signer: Signer) {
    return new VaultFactory(this.address, this.provider, signer);
  }

  async implementation(): Promise<Address> {
    return getAddress(await this.read.getFunction("implementation").staticCall());
  }

  async isAccount(address: string): Promise<boolean> {
    return Boolean(await this.read.getFunction("isAccount").staticCall(requireAddress(address)));
  }

  /** The address a vault will have, before it is created (CREATE2). */
  async predictAddress(creator: string, config: CreateVaultConfig): Promise<Address> {
    return getAddress(
      await this.read.getFunction("predictAddress").staticCall(
        requireAddress(creator, "creator"),
        config.signers.map((s) => requireAddress(s.address, "signer")),
        config.signers.map((s) => s.type),
        config.threshold,
        config.minHumanApprovals,
        config.salt,
      ),
    );
  }

  async create(config: CreateVaultConfig): Promise<ContractTransactionResponse> {
    if (!this.signer) throw new Error("Connect a wallet to create a vault");
    const errors = validateVaultConfig(config);
    if (errors.length) throw new Error(errors.join("; "));
    const factory = new Contract(this.address, LithoVaultFactoryAbi as unknown as string, this.signer);
    return factory.getFunction("createAccount")(
      config.signers.map((s) => requireAddress(s.address, "signer")),
      config.signers.map((s) => s.type),
      config.threshold,
      config.minHumanApprovals,
      config.salt,
    );
  }

  static createdFromReceipt(receipt: ContractTransactionReceipt | null): VaultCreatedEvent {
    for (const log of receipt?.logs ?? []) {
      const created = parseCreated({ ...log, transactionHash: log.transactionHash });
      if (created) return created;
    }
    throw new Error("No AccountCreated event in the receipt");
  }

  /**
   * Vaults created through this factory, scanned from events in chunks. Production apps use the
   * indexer for this; the scan is the fallback and for small ranges.
   */
  async createdVaults(fromBlock: number, toBlock?: number, chunk = 5_000): Promise<VaultCreatedEvent[]> {
    const latest = toBlock ?? (await this.provider.getBlockNumber());
    const topic = factoryInterface.getEvent("AccountCreated")!.topicHash;
    const out: VaultCreatedEvent[] = [];
    for (let start = fromBlock; start <= latest; start += chunk) {
      const logs = await this.provider.getLogs({
        address: this.address,
        topics: [topic],
        fromBlock: start,
        toBlock: Math.min(latest, start + chunk - 1),
      });
      for (const log of logs) {
        const created = parseCreated(log);
        if (created) out.push(created);
      }
    }
    return out;
  }
}
