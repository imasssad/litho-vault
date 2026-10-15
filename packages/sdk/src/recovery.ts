import { Contract, getAddress, type ContractTransactionResponse, type Provider, type Signer } from "ethers";
import { requireAddress } from "./address";
import { RecoveryGuardAbi, recoveryGuardInterface } from "./abi";
import type { Address, RecoveryConfig, RecoveryRequest } from "./types";

export type RecoveryRequestState = "pending" | "ready" | "executed" | "cancelled" | "expired" | "stale";

export function recoveryRequestState(request: RecoveryRequest, currentEpoch: bigint, threshold: number, now: bigint): RecoveryRequestState {
  if (request.executed) return "executed";
  if (request.cancelled) return "cancelled";
  if (request.configEpoch !== currentEpoch) return "stale";
  if (now > request.expiresAt) return "expired";
  if (now >= request.executeAfter && request.approvals >= BigInt(threshold)) return "ready";
  return "pending";
}

/**
 * Client for the shared Recovery Guard. Guardians call it directly; owners cancel a request
 * through a vault proposal (`adminCalls(vault).cancelRecovery`), which skips the timelock.
 */
export class RecoveryGuardClient {
  readonly address: Address;
  private readonly read: Contract;

  constructor(
    address: string,
    private readonly provider: Provider,
    private readonly signer?: Signer,
  ) {
    this.address = requireAddress(address, "recovery guard");
    this.read = new Contract(this.address, RecoveryGuardAbi as unknown as string, provider);
  }

  withSigner(signer: Signer) {
    return new RecoveryGuardClient(this.address, this.provider, signer);
  }

  private write() {
    if (!this.signer) throw new Error("Connect a guardian wallet to do this");
    return new Contract(this.address, RecoveryGuardAbi as unknown as string, this.signer);
  }

  async config(vault: string): Promise<RecoveryConfig> {
    const c = await this.read.getFunction("configOf").staticCall(vault);
    return { enabled: Boolean(c.enabled), threshold: Number(c.threshold), delay: BigInt(c.delay), window: BigInt(c.window) };
  }

  async requestCount(vault: string): Promise<bigint> {
    return BigInt(await this.read.getFunction("recoveryCount").staticCall(vault));
  }

  async request(vault: string, id: bigint): Promise<RecoveryRequest> {
    const [r, approvals] = await Promise.all([
      this.read.getFunction("requestOf").staticCall(vault, id),
      this.read.getFunction("approvals").staticCall(vault, id),
    ]);
    return {
      id,
      oldSigner: getAddress(r.oldSigner),
      newSigner: getAddress(r.newSigner),
      proposer: getAddress(r.proposer),
      configEpoch: BigInt(r.configEpoch),
      executeAfter: BigInt(r.executeAfter),
      expiresAt: BigInt(r.expiresAt),
      executed: Boolean(r.executed),
      cancelled: Boolean(r.cancelled),
      approvals: BigInt(approvals),
    };
  }

  /** Newest first. */
  async requests(vault: string, limit = 20): Promise<RecoveryRequest[]> {
    const count = await this.requestCount(vault);
    const ids: bigint[] = [];
    for (let id = count; id >= 1n && ids.length < limit; id--) ids.push(id);
    return Promise.all(ids.map((id) => this.request(vault, id)));
  }

  async hasApproved(vault: string, id: bigint, guardian: string): Promise<boolean> {
    return Boolean(await this.read.getFunction("recoveryApprovedBy").staticCall(vault, id, guardian));
  }

  async propose(vault: string, oldSigner: string, newSigner: string): Promise<ContractTransactionResponse> {
    return this.write().getFunction("proposeRecovery")(requireAddress(vault, "vault"), requireAddress(oldSigner, "lost signer"), requireAddress(newSigner, "new signer"));
  }

  async approve(vault: string, id: bigint): Promise<ContractTransactionResponse> {
    return this.write().getFunction("approveRecovery")(vault, id);
  }

  async execute(vault: string, id: bigint): Promise<ContractTransactionResponse> {
    return this.write().getFunction("executeRecovery")(vault, id);
  }

  static requestIdFromLogs(logs: readonly { topics: readonly string[]; data: string }[]): bigint {
    for (const log of logs) {
      try {
        const parsed = recoveryGuardInterface.parseLog(log);
        if (parsed?.name === "RecoveryProposed") return BigInt(parsed.args.requestId);
      } catch {
        // not a guard event
      }
    }
    throw new Error("No RecoveryProposed event");
  }
}
