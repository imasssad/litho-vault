// Audits deployed vaults for the LV-01 / AV-01 precondition: an agent signer allowed to call a
// selector whose token effects the budget system cannot decode ("opaque"), on a target with no
// account-wide asset limit to catch it by measurement.
//
// Why it is written this way: the agent allowlists are mappings keyed by the agent's current
// generation, so they cannot be enumerated from state. Logs supply the candidates
// (AgentSelectorSet / AgentTargetSet) and the public views supply the truth
// (agentSelectorAllowed / agentTargetAllowed), which read through agentGeneration. A candidate is
// only reported after the live view confirms it.
//
// Two ways of "turning an agent off" differ here, and the difference is the point:
//   - removed or replaced as a signer bumps agentGeneration (AgentGuard._clearAgent), so the old
//     allowlist is unreachable and the views return false. Such an agent is not reported at all.
//   - revokeAgent() only sets permission.enabled = false. The target and selector allowlists
//     survive at the same generation, so re-enabling the agent restores them verbatim. That is
//     reported as "latent": not exploitable while disabled, but it should not be left lying there.
//
//   LITHO_RPC_URL=https://... node scripts/audit-agent-selectors.mjs [--json out.json]
//
// Exits 1 if any vault currently meets the full precondition, 0 if none do, 2 on an error that
// stopped the scan (so a clean exit always means the chain was actually read).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Contract, JsonRpcProvider } from "ethers";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RPC = process.env.LITHO_RPC_URL ?? "https://rpc-mainnet.litho.ai";
const CHUNK = Number(process.env.LOG_CHUNK ?? 50_000);

// The only calldata shapes PolicyGuard._tokenSpend decodes an amount out of, plus the empty
// selector (a plain value transfer, whose amount is declared by calls[i].value instead).
const ACCOUNTABLE = new Map([
  ["0x00000000", "plain value transfer (no calldata)"],
  ["0xa9059cbb", "transfer(address,uint256)"],
  ["0x23b872dd", "transferFrom(address,address,uint256)"],
  ["0x095ea7b3", "approve(address,uint256)"],
  ["0x39509351", "increaseAllowance(address,uint256)"],
]);
const SIGNER_TYPE_AGENT = 3;

const artifact = (p) => JSON.parse(readFileSync(path.join(root, "packages/contracts/artifacts/contracts", p), "utf8")).abi;
// Overridable so the scanner itself can be exercised against a local fixture chain.
const record = JSON.parse(readFileSync(process.env.DEPLOYMENT_RECORD ?? path.join(root, "deployments/mainnet-9005.json"), "utf8"));

/** eth_getLogs in bounded ranges: public nodes cap the span, and a silent cap would under-report. */
async function logsInChunks(contract, filter, fromBlock, toBlock) {
  const out = [];
  for (let start = fromBlock; start <= toBlock; start += CHUNK) {
    const end = Math.min(start + CHUNK - 1, toBlock);
    let attempt = 0;
    for (;;) {
      try {
        out.push(...(await contract.queryFilter(filter, start, end)));
        break;
      } catch (error) {
        if (++attempt > 3) throw new Error(`eth_getLogs failed for ${start}-${end}: ${error.shortMessage ?? error.message}`);
        await new Promise((r) => setTimeout(r, 500 * attempt));
      }
    }
  }
  return out;
}

/** Candidate (agent -> values) from logs, then confirmed one by one against the live view. */
async function confirmed(events, keyOf, check) {
  const candidates = new Map();
  for (const e of events) {
    const agent = e.args.agent;
    if (!candidates.has(agent)) candidates.set(agent, new Set());
    // Keep every value ever set, allowed or not: the live view decides, not the last log.
    candidates.get(agent).add(keyOf(e));
  }
  const live = new Map();
  for (const [agent, values] of candidates) {
    const held = [];
    for (const value of values) if (await check(agent, value)) held.push(value);
    if (held.length) live.set(agent, held);
  }
  return live;
}

async function main() {
  const provider = new JsonRpcProvider(RPC, undefined, { staticNetwork: true });
  const network = await provider.getNetwork();
  if (Number(network.chainId) !== record.chainId) {
    throw new Error(`RPC is chain ${network.chainId}, deployment record is chain ${record.chainId}`);
  }
  const head = await provider.getBlockNumber();
  const factoryAbi = artifact("LithoVaultFactory.sol/LithoVaultFactory.json");
  const accountAbi = artifact("LithoVaultAccount.sol/LithoVaultAccount.json");
  const factory = new Contract(record.contracts.factory.address, factoryAbi, provider);

  console.log(`chain ${network.chainId}  head ${head}  factory ${record.contracts.factory.address}`);
  const created = await logsInChunks(factory, factory.filters.AccountCreated(), record.deployBlock, head);
  console.log(`${created.length} vault(s) created since block ${record.deployBlock}\n`);

  const findings = [];
  for (const event of created) {
    const address = event.args.account;
    const vault = new Contract(address, accountAbi, provider);

    // Only vaults that actually have an AGENT signer right now can meet the precondition.
    const [signers, types] = await vault.getSigners();
    const agentSigners = new Set(signers.filter((_, i) => Number(types[i]) === SIGNER_TYPE_AGENT).map((s) => s.toLowerCase()));
    if (agentSigners.size === 0) continue;

    const selectorLogs = await logsInChunks(vault, vault.filters.AgentSelectorSet(), event.blockNumber, head);
    const targetLogs = await logsInChunks(vault, vault.filters.AgentTargetSet(), event.blockNumber, head);
    const liveSelectors = await confirmed(selectorLogs, (e) => e.args.selector, (a, s) => vault.agentSelectorAllowed(a, s));
    const liveTargets = await confirmed(targetLogs, (e) => e.args.target, (a, t) => vault.agentTargetAllowed(a, t));

    for (const [agent, selectors] of liveSelectors) {
      if (!agentSigners.has(agent.toLowerCase())) continue; // no longer an agent signer on this vault
      const opaque = selectors.filter((s) => !ACCOUNTABLE.has(s));
      if (opaque.length === 0) continue;

      const permission = await vault.agentPermission(agent);
      const targets = liveTargets.get(agent) ?? [];
      // The third precondition: a target with no account-wide limit has no measured-outflow
      // backstop, so an opaque call on it is charged nothing at all.
      const unmeasured = [];
      for (const target of targets) {
        const limit = await vault.assetLimit(target);
        if (limit.maxPerTx === 0n && limit.maxPerDay === 0n) unmeasured.push(target);
      }
      findings.push({
        vault: address,
        agent,
        opaqueSelectors: opaque,
        allowedTargets: targets,
        targetsWithoutAccountWideLimit: unmeasured,
        enabled: permission.enabled,
        canPropose: permission.canPropose,
        canApprove: permission.canApprove,
        minHumanCosigners: Number(permission.minHumanCosigners),
        // Exploitable as described only when the agent can still act and at least one allowed
        // target is unmeasured; otherwise it is a latent misconfiguration worth tidying.
        meetsFullPrecondition: permission.enabled && (permission.canPropose || permission.canApprove) && unmeasured.length > 0,
      });
    }
  }

  const report = { scannedAt: new Date().toISOString(), rpc: RPC, chainId: Number(network.chainId), headBlock: head, vaultsCreated: created.length, findings };
  const jsonArg = process.argv.indexOf("--json");
  if (jsonArg !== -1 && process.argv[jsonArg + 1]) {
    writeFileSync(process.argv[jsonArg + 1], `${JSON.stringify(report, null, 2)}\n`);
    console.log(`wrote ${process.argv[jsonArg + 1]}`);
  }

  if (findings.length === 0) {
    console.log("No vault has an agent holding an opaque (undecodable) selector. Precondition not met anywhere.");
    return 0;
  }
  for (const f of findings) {
    console.log(`${f.meetsFullPrecondition ? "AT RISK" : "latent "}  vault ${f.vault}  agent ${f.agent}`);
    console.log(`          opaque selectors: ${f.opaqueSelectors.join(", ")}`);
    console.log(`          targets without an account-wide limit: ${f.targetsWithoutAccountWideLimit.join(", ") || "none"}`);
    console.log(`          enabled=${f.enabled} canPropose=${f.canPropose} canApprove=${f.canApprove} minHumanCosigners=${f.minHumanCosigners}`);
  }
  const atRisk = findings.filter((f) => f.meetsFullPrecondition).length;
  console.log(`\n${findings.length} agent(s) with an opaque selector; ${atRisk} meet the full LV-01 precondition.`);
  return atRisk > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(`scan did not complete: ${error.message}`);
    process.exit(2);
  },
);
