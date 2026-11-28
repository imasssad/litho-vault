import type { Provider, TransactionRequest } from "ethers";
import { accountInterface } from "./abi";
import { formatAmount } from "./format";
import type { Address, Call } from "./types";

export interface FeeEstimate {
  gasLimit: bigint;
  /** Price per gas used for the estimate (maxFeePerGas on EIP-1559 chains, else gasPrice). */
  pricePerGas: bigint;
  /** gasLimit × pricePerGas, in wei of LITHO: the most this transaction can cost. */
  maxFee: bigint;
  formatted: string;
  /** True when the gas limit is computed from a formula rather than `eth_estimateGas`. */
  approximate: boolean;
}

/** Headroom added to eth_estimateGas, as wallets do. */
const BUFFER_PERCENT = 20n;

export async function gasPrice(provider: Provider): Promise<bigint> {
  const fees = await provider.getFeeData();
  return fees.maxFeePerGas ?? fees.gasPrice ?? 0n;
}

export async function estimateFee(provider: Provider, tx: TransactionRequest): Promise<FeeEstimate> {
  const [estimate, price] = await Promise.all([provider.estimateGas(tx), gasPrice(provider)]);
  const gasLimit = (estimate * (100n + BUFFER_PERCENT)) / 100n;
  return toEstimate(gasLimit, price, false);
}

function toEstimate(gasLimit: bigint, price: bigint, approximate: boolean): FeeEstimate {
  const maxFee = gasLimit * price;
  // Shown to 8 decimals: a fee below that is "< 0.00000001", not "0" (which would read as free).
  const amount = maxFee > 0n && maxFee < 10n ** 10n ? "< 0.00000001" : formatAmount(maxFee, 18, 8);
  return { gasLimit, pricePerGas: price, maxFee, formatted: `${approximate ? "~ " : ""}${amount} LITHO`, approximate };
}

/**
 * Upper-bound gas for executing a batch before it can be estimated directly (e.g. while it still
 * needs approvals): the vault's fixed overhead, per-signer approval counting, per-call overhead,
 * the calldata and the simulated gas of the calls themselves.
 */
export function approximateExecutionGas(calls: readonly Call[], signerCount: number, simulatedCallGas: bigint | null, limitedAssets = 0): bigint {
  const calldataBytes = calls.reduce((n, c) => n + (c.data.length - 2) / 2, 0);
  const base = 90_000n + BigInt(signerCount) * 7_000n + BigInt(limitedAssets) * 15_000n;
  const perCall = BigInt(calls.length) * 15_000n + BigInt(calldataBytes) * 40n;
  const inner = simulatedCallGas ?? BigInt(calls.length) * 50_000n;
  const withValue = BigInt(calls.filter((c) => c.value > 0n).length) * 9_000n;
  return base + perCall + inner + withValue;
}

export interface ProposalFees {
  approve: FeeEstimate | null;
  execute: FeeEstimate | null;
  propose: FeeEstimate | null;
}

/** Fee for proposing a batch from `from`. */
export async function estimateProposeFee(provider: Provider, vault: Address, from: Address, calls: readonly Call[]): Promise<FeeEstimate> {
  const data = accountInterface.encodeFunctionData("propose", [
    calls.map((c) => ({ target: c.target, value: c.value, data: c.data })),
    0n,
    0n,
    "0x" + "00".repeat(32),
  ]);
  return estimateFee(provider, { from, to: vault, data });
}

/** Approve and execute fees; falls back to the approximation when execution is not possible yet. */
export async function estimateProposalFees(
  provider: Provider,
  vault: Address,
  id: bigint,
  from: Address,
  calls: readonly Call[],
  signerCount: number,
  simulatedCallGas: bigint | null,
  limitedAssets = 0,
): Promise<ProposalFees> {
  const price = await gasPrice(provider);
  const attempt = async (data: string) => {
    try {
      return await estimateFee(provider, { from, to: vault, data });
    } catch {
      return null;
    }
  };
  const [approve, execute] = await Promise.all([
    attempt(accountInterface.encodeFunctionData("approve", [id])),
    attempt(accountInterface.encodeFunctionData("execute", [id])),
  ]);
  return {
    approve: approve ?? toEstimate(90_000n, price, true),
    execute: execute ?? toEstimate(approximateExecutionGas(calls, signerCount, simulatedCallGas, limitedAssets), price, true),
    propose: null,
  };
}
