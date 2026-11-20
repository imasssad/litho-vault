// Audits deployed vaults for the LV-01 / AV-01 / LVT-01 precondition: an agent signer allowed to
// call a selector whose token effects the budget system cannot decode ("opaque"), on a target the
// deployed build lets such a call reach.
//
// What "reach" means depends on the build, and Autha O-12 is why the rule is spelled out per
// build rather than shared: the first version of this scan required "no account-wide asset limit"
// (the measurement backstop) and reported only level-2 targets on level-shaped builds. Both
// halves under-reported. A limit measures outflow DURING the batch, so it catches a transfer but
// not an allowance — an opaque approveAndCall on a limited token drains later, outside any batch
// (LVT-H7) — and on the builds without the approval-door check, a level-1 agent that can approve
// carries a human-proposed attack to quorum (LVT-H6). So on every build before the twin rule,
// every live target is reachable, limited or not.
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
// Every deployment record the chain carries is scanned, each factory from its own deploy block.
// DEPLOYMENT_RECORD names a single one instead (how the tests point this at a fixture chain).
//
// Exits 1 if any vault currently meets the full precondition, 0 if none do, 2 on an error that
// stopped the scan (so a clean exit always means the chain was actually read).
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Contract, JsonRpcProvider } from "ethers";
import { logsInChunks } from "./lib/log-range.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// `||`, not `??`: a workflow_dispatch input that was left blank arrives as an empty string,
// which is not nullish, so `??` would hand the provider "" on every scheduled run.
const RPC = process.env.LITHO_RPC_URL?.trim() || "https://rpc-mainnet.litho.ai";
const CHUNK = Number(process.env.LOG_CHUNK ?? 10_000);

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

// The target allowlist has two deployed shapes, and the scan has to read whichever is on the
// chain in front of it — not whichever this checkout happens to compile:
//
//   v1.0.1 (chain 9005 today)  AgentTargetSet(agent, target, bool)  agentTargetAllowed -> bool
//   the LVT-01 fix             AgentTargetSet(agent, target, uint8) agentTargetLevel   -> uint8
//
// Taking these from packages/contracts/artifacts would have scanned mainnet with the fixed
// build's ABI: `agentTargetAllowed` is not in it (the call would throw), and the event's topic0
// differs, so the log filter would have matched none of v1.0.1's AgentTargetSet logs and the scan
// would have reported mainnet clean for the wrong reason. Hence explicit fragments.
const TARGET_SHAPES = [
  {
    name: "level",
    build: "a level build (2 is the reviewed opt-in for calls the account cannot account for)",
    abi: [
      "event AgentTargetSet(address indexed agent, address indexed target, uint8 level)",
      "function agentTargetLevel(address agent, address target) view returns (uint8)",
    ],
    read: async (c, agent, target) => Number(await c.agentTargetLevel(agent, target)),
  },
  {
    name: "allowed",
    build: "v1.0.1 (a boolean allowlist)",
    abi: [
      "event AgentTargetSet(address indexed agent, address indexed target, bool allowed)",
      "function agentTargetAllowed(address agent, address target) view returns (bool)",
    ],
    read: async (c, agent, target) => ((await c.agentTargetAllowed(agent, target)) ? 1 : 0),
  },
];
const ZERO = "0x0000000000000000000000000000000000000000";

// Two deployed builds answer agentTargetLevel, and only one of them is fixed: v1.2.0 guards the
// propose door alone and excuses opaque calls on limited targets (both LVT-01 paths open), while
// the twin-rule build applies the accountability rule at propose AND approval and dropped the
// limited-target escape. The discriminator is maxSelfCallDelay(), which exists only in the
// twin-rule release (it arrived with LVT-07's delay floor in the same commit range); probing a
// view the older build cannot answer is the same trick targetShapeOf already relies on.
const TWIN_RULE_ABI = ["function maxSelfCallDelay() view returns (uint64)"];
async function carriesTwinRule(address, provider) {
  try {
    await new Contract(address, TWIN_RULE_ABI, provider).maxSelfCallDelay();
    return true;
  } catch {
    return false;
  }
}

const TRANSFER_FROM = "0x23b872dd";
const ERC165_ABI = ["function supportsInterface(bytes4 interfaceId) view returns (bool)"];
const ERC721_ID = "0x80ac58cd";
const ERC1155_ID = "0xd9b67a26";

/** ERC-165 probe for the NFT interfaces; a contract that reverts or answers false is not one. */
async function isNftContract(address, provider) {
  const c = new Contract(address, ERC165_ABI, provider);
  for (const id of [ERC721_ID, ERC1155_ID]) {
    const yes = await c.supportsInterface(id).catch(() => false);
    if (yes) return true;
  }
  return false;
}

/**
 * Which shape the deployed account answers. The account has no fallback function, so a call to a
 * selector it does not have reverts; a shape that answers is the shape that is there. Neither
 * answering is an error that stops the scan, never a clean "nothing found".
 */
async function targetShapeOf(address, provider) {
  for (const shape of TARGET_SHAPES) {
    try {
      await shape.read(new Contract(address, shape.abi, provider), ZERO, ZERO);
      return shape;
    } catch {
      // try the next shape
    }
  }
  throw new Error(`${address} answers neither agentTargetLevel nor agentTargetAllowed; cannot read its agent target allowlist`);
}

const artifact = (p) => JSON.parse(readFileSync(path.join(root, "packages/contracts/artifacts/contracts", p), "utf8")).abi;

const DEPLOYMENTS = process.env.DEPLOYMENTS_DIR ?? path.join(root, "deployments");
const RECORD_PREFIX = process.env.RECORD_PREFIX ?? "mainnet-9005";

/**
 * Every deployment record for the chain, oldest factory first.
 *
 * A chain carries more than one once a release has been deployed. The superseded factory creates
 * nothing new, but the vaults it already created are live and still hold agents, so reading a
 * single record would walk one factory's AccountCreated logs and report the chain clean while the
 * other factory's vaults went unread -- the same mistake as verifying one deployment and printing
 * PASS for another. DEPLOYMENT_RECORD still names exactly one, which is how the tests point the
 * scan at a local fixture chain.
 */
function loadRecords() {
  const paths = process.env.DEPLOYMENT_RECORD
    ? [process.env.DEPLOYMENT_RECORD]
    : readdirSync(DEPLOYMENTS)
        .filter((f) => f.startsWith(RECORD_PREFIX) && f.endsWith(".json"))
        .map((f) => path.join(DEPLOYMENTS, f));
  const loaded = paths
    .map((file) => ({ file, record: JSON.parse(readFileSync(file, "utf8")) }))
    .sort((a, b) => Number(a.record.deployBlock ?? 0) - Number(b.record.deployBlock ?? 0));
  if (loaded.length === 0) throw new Error(`No deployment record matching ${RECORD_PREFIX}* in ${DEPLOYMENTS}`);
  return loaded;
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
  const records = loadRecords();
  // batchMaxCount 1: the node answers a JSON-RPC batch with a shape ethers cannot match up,
  // which surfaces as "could not coalesce error". Every other caller in this repo sends singly.
  const provider = new JsonRpcProvider(RPC, undefined, { staticNetwork: true, cacheTimeout: -1, batchMaxCount: 1 });
  const network = await provider.getNetwork();
  for (const { file, record } of records) {
    if (Number(network.chainId) !== record.chainId) {
      throw new Error(`RPC is chain ${network.chainId}, deployment record ${path.basename(file)} is chain ${record.chainId}`);
    }
  }
  const head = await provider.getBlockNumber();
  const factoryAbi = artifact("LithoVaultFactory.sol/LithoVaultFactory.json");
  const accountAbi = artifact("LithoVaultAccount.sol/LithoVaultAccount.json");

  // One pass per factory, each from its own deploy block. Two records naming the same factory
  // (a re-recorded deployment) are walked once, and a vault seen twice is scanned once.
  const created = [];
  const factories = [];
  const seenFactory = new Set();
  const seenVault = new Set();
  for (const { file, record } of records) {
    const address = record.contracts.factory.address;
    if (seenFactory.has(address.toLowerCase())) continue;
    seenFactory.add(address.toLowerCase());
    const factory = new Contract(address, factoryAbi, provider);
    console.log(`chain ${network.chainId}  head ${head}  factory ${address}  (${path.basename(file)})`);
    const events = await logsInChunks(factory, factory.filters.AccountCreated(), record.deployBlock, head, { chunk: CHUNK });
    console.log(`  ${events.length} vault(s) created since block ${record.deployBlock}`);
    factories.push({ factory: address, record: path.basename(file), deployBlock: record.deployBlock, vaultsCreated: events.length });
    for (const event of events) {
      if (seenVault.has(event.args.account.toLowerCase())) continue;
      seenVault.add(event.args.account.toLowerCase());
      created.push(event);
    }
  }
  console.log(`${created.length} distinct vault(s) across ${factories.length} factory(ies)\n`);

  const findings = [];
  for (const event of created) {
    const address = event.args.account;
    const vault = new Contract(address, accountAbi, provider);

    // Only vaults that actually have an AGENT signer right now can meet the precondition.
    const [signers, types] = await vault.getSigners();
    const agentSigners = new Set(signers.filter((_, i) => Number(types[i]) === SIGNER_TYPE_AGENT).map((s) => s.toLowerCase()));
    if (agentSigners.size === 0) continue;

    const shape = await targetShapeOf(address, provider);
    const targetView = new Contract(address, shape.abi, provider);
    const selectorLogs = await logsInChunks(vault, vault.filters.AgentSelectorSet(), event.blockNumber, head, { chunk: CHUNK });
    const targetLogs = await logsInChunks(targetView, targetView.filters.AgentTargetSet(), event.blockNumber, head, { chunk: CHUNK });
    const liveSelectors = await confirmed(selectorLogs, (e) => e.args.selector, (a, s) => vault.agentSelectorAllowed(a, s));
    // Level 0 is "not allowed" in both shapes, so this reads the same either way.
    const liveTargets = await confirmed(targetLogs, (e) => e.args.target, async (a, t) => (await shape.read(targetView, a, t)) !== 0);

    for (const [agent, selectors] of liveSelectors) {
      if (!agentSigners.has(agent.toLowerCase())) continue; // no longer an agent signer on this vault
      const opaque = selectors.filter((s) => !ACCOUNTABLE.has(s));
      // transferFrom is in the ACCOUNTABLE map, and that is exactly why the first version of
      // this rule missed Autha LVT-08: "decoded" is not "measured". An agent holding it can move
      // a third party's allowance to the vault uncharged on any build without the LVT-08 rule,
      // and the same selector on an ERC-721 target charges the token ID as an amount. So an
      // agent whose only risky selector is transferFrom is still a finding, never a skip.
      const hasTransferFrom = selectors.some((s) => s.toLowerCase() === TRANSFER_FROM);
      if (opaque.length === 0 && !hasTransferFrom) continue;

      const permission = await vault.agentPermission(agent);
      const targets = liveTargets.get(agent) ?? [];
      // Level 2 is the explicit opt-in the twin-rule build requires before an agent may call a
      // target the account cannot account for. On v1.0.1 every allowed target reads as 1: the
      // build has no opt-in, which is the finding.
      const levels = {};
      for (const target of targets) levels[target] = await shape.read(targetView, agent, target);
      // Recorded as detail, NOT as a reachability filter (Autha O-12): a limit measures outflow
      // during the batch, so it catches a direct transfer but never an allowance the opaque call
      // grants — the spender drains later, outside any batch (LVT-H7).
      const unmeasured = [];
      for (const target of targets) {
        const limit = await vault.assetLimit(target);
        if (limit.maxPerTx === 0n && limit.maxPerDay === 0n) unmeasured.push(target);
      }
      // What an opaque call could actually reach, which depends on the build:
      //   - v1.0.1, and the level build WITHOUT the twin rule (v1.2.0): every live target. The
      //     propose-door-only check is sidestepped by a human proposing and the agent approving
      //     (LVT-H6), and the limited-target escape waves opaque allowances through (LVT-H7) —
      //     both Autha LVT-01 paths, open on these builds.
      //   - the twin-rule build: only targets the owners set to level 2. Level 1 is refused at
      //     the propose door and the approval door alike, so reporting it would be a false alarm;
      //     a level-2 target is exposure the owners accepted in review, reported so the owners
      //     see what they accepted.
      const twinRule = shape.name === "level" && (await carriesTwinRule(address, provider));
      const reachable = twinRule ? targets.filter((t) => levels[t] >= 2) : [...targets];
      // The LVT-08 shapes. On builds without the twin rule, both are open and every live target
      // is already in `reachable`. On the twin-rule build — which on chain always carries the
      // LVT-08 from-must-be-the-vault rule, since no earlier twin-rule build was ever deployed —
      // the third-party-allowance shape is refused on chain, but an NFT contract at level 1 is
      // still movable within a cap of token IDs: the contract cannot afford the ERC-165 probe,
      // the SDK review refuses the configuration, and this scan is the check on configurations
      // that bypassed the SDK. The probe treats a revert as "not an NFT".
      const nftLevel1 = [];
      if (twinRule && hasTransferFrom) {
        for (const target of targets) {
          if (levels[target] !== 1) continue;
          if (await isNftContract(target, provider)) nftLevel1.push(target);
        }
        for (const t of nftLevel1) if (!reachable.includes(t)) reachable.push(t);
      }
      findings.push({
        vault: address,
        agent,
        build: twinRule ? "twin-rule (accountability at propose and approval; LVT-01 closed)" : shape.build,
        lvt01Open: !twinRule,
        opaqueSelectors: opaque,
        holdsTransferFrom: hasTransferFrom,
        erc721TargetsAtLevel1: nftLevel1,
        allowedTargets: targets,
        targetLevels: levels,
        targetsWithoutAccountWideLimit: unmeasured,
        targetsAnOpaqueCallCouldReach: reachable,
        enabled: permission.enabled,
        canPropose: permission.canPropose,
        canApprove: permission.canApprove,
        minHumanCosigners: Number(permission.minHumanCosigners),
        // Exploitable as described only when the agent can still act (propose OR approve: on the
        // open builds approving a human's proposal is attack path 1) and something is reachable;
        // otherwise it is a latent misconfiguration worth tidying.
        meetsFullPrecondition: permission.enabled && (permission.canPropose || permission.canApprove) && reachable.length > 0,
      });
    }
  }

  const report = { scannedAt: new Date().toISOString(), rpc: RPC, chainId: Number(network.chainId), headBlock: head, factories, vaultsCreated: created.length, findings };
  const jsonArg = process.argv.indexOf("--json");
  if (jsonArg !== -1 && process.argv[jsonArg + 1]) {
    writeFileSync(process.argv[jsonArg + 1], `${JSON.stringify(report, null, 2)}\n`);
    console.log(`wrote ${process.argv[jsonArg + 1]}`);
  }

  if (findings.length === 0) {
    console.log("No vault has an agent holding an opaque (undecodable) selector or transferFrom. Precondition not met anywhere.");
    return 0;
  }
  for (const f of findings) {
    console.log(`${f.meetsFullPrecondition ? "AT RISK" : "latent "}  vault ${f.vault}  agent ${f.agent}`);
    console.log(`          opaque selectors: ${f.opaqueSelectors.join(", ") || "none"}${f.holdsTransferFrom ? "  (holds transferFrom: LVT-08 shapes apply)" : ""}`);
    if (f.erc721TargetsAtLevel1.length > 0) {
      console.log(`          NFT contracts at level 1 (agent caps cannot measure NFTs, LVT-08): ${f.erc721TargetsAtLevel1.join(", ")}`);
    }
    console.log(`          build: ${f.build}${f.lvt01Open ? "  (LVT-01 open on this build)" : ""}`);
    console.log(`          targets reachable by an opaque call: ${f.targetsAnOpaqueCallCouldReach.join(", ") || "none"}`);
    console.log(`          of the allowed targets, without an account-wide limit (no in-batch backstop either): ${f.targetsWithoutAccountWideLimit.join(", ") || "none"}`);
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
