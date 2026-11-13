import { Contract, getAddress, type ContractTransactionResponse, type Provider, type Signer } from "ethers";
import { FreezeGuardAbi, accountInterface, freezeGuardInterface } from "./abi";
import { formatDuration } from "./format";
import type { Address, Call, FreezeConfig, FreezeState } from "./types";

export const FREEZE_LIMITS = { minDuration: 60n * 60n, maxDuration: 7n * 24n * 60n * 60n, maxCooldown: 30n * 24n * 60n * 60n } as const;

export function toFreezeConfig(c: { enabled: unknown; threshold: unknown; duration: unknown; cooldown: unknown }): FreezeConfig {
  return { enabled: Boolean(c.enabled), threshold: Number(c.threshold), duration: BigInt(c.duration as bigint), cooldown: BigInt(c.cooldown as bigint) };
}

/** Problems with freeze settings before they are proposed (the guard enforces the same limits). */
export function freezeConfigErrors(config: FreezeConfig, humans: number): string[] {
  if (!config.enabled) return [];
  const errors: string[] = [];
  if (config.threshold < 1) errors.push("At least one signer must be needed to freeze");
  if (config.threshold > humans) errors.push(`Only ${humans} human signers can vote`);
  if (config.duration < FREEZE_LIMITS.minDuration || config.duration > FREEZE_LIMITS.maxDuration) errors.push("A freeze lasts between 1 hour and 7 days");
  if (config.cooldown > FREEZE_LIMITS.maxCooldown) errors.push("The cooldown is at most 30 days");
  return errors;
}

/**
 * Proposal calls for the freeze settings. `configure` is a self-call (`configureFreeze` on the
 * vault itself): a direct proposal call to FreezeGuard.setConfig is refused on-chain, so only
 * this self-call gets the vault's own administrative delay and epoch bump, same as any other
 * configuration change. `lift` and `voteFor` target the FreezeGuard directly, same as before —
 * lifting isn't a configuration change, so it stays reachable without that wrapper, and both
 * still need the vault's normal approvals and timelock, and run while the vault is frozen.
 */
export function freezeCalls(account: string, freezeGuard: string) {
  const vault = getAddress(account);
  const target = getAddress(freezeGuard);
  return {
    configure: (config: FreezeConfig): Call => ({ target: vault, value: 0n, data: accountInterface.encodeFunctionData("configureFreeze", [config]) }),
    lift: (): Call => ({ target, value: 0n, data: freezeGuardInterface.encodeFunctionData("lift") }),
    /** A parent vault that signs for `child` votes to freeze it through its own proposal. */
    voteFor: (child: string): Call => ({ target, value: 0n, data: freezeGuardInterface.encodeFunctionData("freeze", [getAddress(child)]) }),
  };
}

/** One line for the vault screens. */
export function describeFreeze(state: FreezeState, now: bigint): string {
  if (!state.config.enabled) return "Off";
  if (state.frozen) return `Frozen for ${formatDuration(state.frozenUntil > now ? state.frozenUntil - now : 0n)} more`;
  const rule = `${state.config.threshold} signer${state.config.threshold === 1 ? "" : "s"} can freeze for up to ${formatDuration(state.config.duration)}`;
  return state.votes > 0n ? `${rule} · ${state.votes} of ${state.required} votes now` : rule;
}

/** Client for the shared FreezeGuard: human signers vote here directly. */
export class FreezeGuardClient {
  readonly address: Address;
  private readonly read: Contract;

  constructor(
    address: string,
    private readonly provider: Provider,
    private readonly signer?: Signer,
  ) {
    this.address = getAddress(address);
    this.read = new Contract(this.address, FreezeGuardAbi as unknown as string, provider);
  }

  withSigner(signer: Signer) {
    return new FreezeGuardClient(this.address, this.provider, signer);
  }

  async state(vault: string): Promise<FreezeState> {
    const [config, until, frozen, votes] = await Promise.all([
      this.read.getFunction("configOf").staticCall(vault),
      this.read.getFunction("frozenUntil").staticCall(vault),
      this.read.getFunction("isFrozen").staticCall(vault),
      this.read.getFunction("votes").staticCall(vault),
    ]);
    return { config: toFreezeConfig(config), frozen: Boolean(frozen), frozenUntil: Boolean(frozen) ? BigInt(until) : 0n, votes: BigInt(votes[0]), required: BigInt(votes[1]) };
  }

  /** When `signer` may vote again (0 when it may vote now). */
  async cooldownUntil(vault: string, signer: string): Promise<bigint> {
    return BigInt(await this.read.getFunction("cooldownUntil").staticCall(vault, signer));
  }

  /** Whether `signer` has a vote counting right now. */
  async hasVoted(vault: string, signer: string, now: bigint): Promise<boolean> {
    const [round, voteRound, votedAt] = await Promise.all([
      this.read.getFunction("round").staticCall(vault),
      this.read.getFunction("voteRound").staticCall(vault, signer),
      this.read.getFunction("votedAt").staticCall(vault, signer),
    ]);
    return BigInt(voteRound) === BigInt(round) && BigInt(votedAt) !== 0n && now - BigInt(votedAt) <= 24n * 60n * 60n;
  }

  /** Vote to freeze `vault`. The caller must be one of its human signers. */
  async vote(vault: string): Promise<ContractTransactionResponse> {
    if (!this.signer) throw new Error("Connect a signer wallet to do this");
    return new Contract(this.address, FreezeGuardAbi as unknown as string, this.signer).getFunction("freeze")(getAddress(vault));
  }
}
