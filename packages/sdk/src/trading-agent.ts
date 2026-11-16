/**
 * One proposal that puts a trading agent — a Quantt agent, or any bot that swaps on a DEX —
 * inside an envelope that actually bounds it.
 *
 * The reason this is a helper and not a page of form fields is the LVT-01 rule. A trading agent's
 * work is a swap, and a swap's calldata is not one of the four shapes the vault can decode
 * (`transfer`, `transferFrom`, `approve`, `increaseAllowance`). `SpendOracle._requireAccountable`
 * refuses such a call from an agent unless either
 *
 *   - the target carries an account-wide asset limit, so the measured-outflow guard weighs the
 *     batch afterwards and refuses an undeclared movement, or
 *   - the owners gave the agent **level 2** on that target, which says in the self-call that sets
 *     it that the agent's own per-asset caps do not bound what that target moves.
 *
 * A router is not an asset, so for a DEX the first does not apply and level 2 is the only way the
 * agent can trade at all. Level 2 on its own is a deliberate opening, not a safe default: the
 * agent's caps stop bounding the router. What closes it is an **account-wide** limit on each token
 * the agent trades, which binds every outflow of that token no matter who moved it or how.
 *
 * So the two go together, and this builds them together. Setting the level without the limit is
 * the configuration Autha LVT-01 is about; it is possible by hand on the Agents screen, and it is
 * not what this returns.
 *
 * Nothing here talks to a trading service. The agent's on-chain address is supplied by the caller
 * — in Quantt's case it is what `GET /v1/agents/{id}/wallet` reports, read wherever that service
 * is already signed in, never by this app.
 */
import { NATIVE_ASSET, SignerType } from "./constants";
import { adminCalls } from "./calls";
import { evmAddress, isAnyAddress } from "./address";
import type { AgentPermission, Call, Hex } from "./types";

export interface TradingAgentSetup {
  /** The agent's on-chain address: the key the service signs proposals with. */
  agent: string;
  /** The vault's current threshold, which adding an agent signer must not change. */
  threshold: bigint | number;
  /** The router or pool the agent trades through. Gets level 2, because swaps are opaque. */
  router: string;
  /** The swap entry points the agent may call on that router, as 4-byte selectors. */
  selectors: readonly Hex[];
  /**
   * The tokens the agent trades, each with the account-wide limit that bounds it. These are the
   * figures that hold: they apply to every outflow of the token, including one the router makes.
   */
  assets: readonly { asset: string; maxPerTx: bigint; maxPerDay: bigint }[];
  /** How many humans must co-sign anything the agent proposes. */
  minHumanCosigners: number;
  /** A cap on how many of its proposals can execute in a day. 0 means no count cap. */
  maxTxPerDay: number;
  /** When the agent's authority ends. 0 means no end, which is discouraged for a bot. */
  validUntil: bigint;
}

export interface TradingAgentPlan {
  calls: Call[];
  /** Said plainly so a review screen can show it rather than bury it. */
  warnings: string[];
}

const SELECTOR = /^0x[0-9a-fA-F]{8}$/;

/**
 * The calls for one proposal. They are ordered so the envelope exists before the agent does:
 * `addSigner` last would leave a signer with no permissions for the rest of the batch, and a batch
 * is atomic anyway, but the order is the one a reader expects.
 */
export function tradingAgentCalls(vault: string, setup: TradingAgentSetup): TradingAgentPlan {
  if (!isAnyAddress(setup.agent)) throw new Error("The agent needs an address");
  if (!isAnyAddress(setup.router)) throw new Error("The router needs an address");
  if (evmAddress(setup.agent) === evmAddress(setup.router)) {
    throw new Error("The agent and the router cannot be the same address");
  }
  if (evmAddress(setup.agent) === evmAddress(vault)) {
    throw new Error("A vault cannot be its own agent");
  }
  if (setup.selectors.length === 0) throw new Error("Allow at least one function the agent may call");
  for (const selector of setup.selectors) {
    if (!SELECTOR.test(selector)) throw new Error(`${selector} is not a 4-byte selector`);
  }
  if (setup.assets.length === 0) {
    // Without one of these the level-2 opening has nothing bounding it at all.
    throw new Error("A trading agent needs an account-wide limit on at least one asset");
  }
  for (const { asset, maxPerTx, maxPerDay } of setup.assets) {
    if (asset !== NATIVE_ASSET && !isAnyAddress(asset)) throw new Error(`${asset} is not an asset address`);
    if (maxPerTx <= 0n || maxPerDay <= 0n) {
      // 0 means "nothing allowed" for the agent's own cap, but for the account-wide limit it
      // means "not limited", which is exactly the hole this helper exists to avoid.
      throw new Error("An account-wide limit of 0 does not bound anything; give a real figure");
    }
    if (maxPerTx > maxPerDay) throw new Error("A per-transaction limit above the daily one cannot bind");
  }

  const admin = adminCalls(vault);
  const permission: AgentPermission = {
    enabled: true,
    canPropose: true,
    // A bot that can approve is a bot that can carry a quorum. It proposes; humans approve.
    canApprove: false,
    canExecute: false,
    requireAIAssessment: false,
    minHumanCosigners: setup.minHumanCosigners,
    maxTxPerDay: setup.maxTxPerDay,
    validAfter: 0n,
    validUntil: setup.validUntil,
  };

  const calls: Call[] = [
    admin.addSigner(setup.agent, SignerType.AGENT, setup.threshold),
    admin.setAgentPermission(setup.agent, permission),
    admin.setAgentTarget(setup.agent, setup.router, 2),
    ...setup.selectors.map((selector) => admin.setAgentSelector(setup.agent, selector, true)),
    ...setup.assets.flatMap(({ asset, maxPerTx, maxPerDay }) => [
      admin.setAssetLimit(asset, maxPerTx, maxPerDay),
      admin.setAgentAssetLimit(setup.agent, asset, maxPerTx, maxPerDay),
    ]),
  ];

  const warnings = [
    `The agent may call ${evmAddress(setup.router)} with any calldata (level 2), so its own per-asset caps do not bound what that contract moves. What bounds it is the account-wide limit on each asset below.`,
  ];
  if (setup.validUntil === 0n) warnings.push("This agent's authority has no end date.");
  if (setup.minHumanCosigners === 0) warnings.push("No human has to co-sign what this agent proposes.");
  return { calls, warnings };
}
