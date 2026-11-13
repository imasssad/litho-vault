// A Quantts (or any other) automated agent operating a Litho Vault, as a long-running bot would:
// an ordinary private key, no browser, no wallet extension, no Quantts-specific code anywhere.
//
//   LITHO_RPC_URL=https://rpc-mainnet.litho.ai \
//   VAULT=litho1... or 0x... \
//   AGENT_KEY=0x<private key of the agent signer> \
//   TO=litho1... or 0x...  AMOUNT=0.25 \
//   node examples/quantts-agent.mjs [--execute]
//
// Default is a dry run: it checks the envelope and prints what it would do. Add --execute to
// actually send the proposal. The agent never completes a transfer on its own — the vault's
// `minHumanCosigners` is enforced on-chain — so this proposes and then reports what is still
// needed. Exits 0 when the state is as expected, 1 when the agent cannot act, 2 on a failure.
import { JsonRpcProvider, Wallet, formatEther, parseEther } from "ethers";
import { LithoVault, PROPOSAL_STATE_LABEL, ProposalState, SignerType, callBuilders, proposalIdFromReceipt, toLithoAddress } from "@litho-vault/sdk";

const { LITHO_RPC_URL = "https://rpc-mainnet.litho.ai", VAULT, AGENT_KEY, TO, AMOUNT } = process.env;
const execute = process.argv.includes("--execute");

function required(name, value) {
  if (!value) throw new Error(`${name} is required (see the header of this file)`);
  return value;
}

async function main() {
  required("VAULT", VAULT);
  required("AGENT_KEY", AGENT_KEY);
  required("TO", TO);
  required("AMOUNT", AMOUNT);
  const amount = parseEther(AMOUNT);

  const provider = new JsonRpcProvider(LITHO_RPC_URL, undefined, { staticNetwork: true });
  const agent = new Wallet(AGENT_KEY, provider);
  const vault = new LithoVault(VAULT, { provider });
  const snapshot = await vault.snapshot();

  // 1. Is this key actually an agent signer on this vault? A bot should check rather than
  //    discover it from a revert.
  const me = snapshot.signers.find((s) => s.address.toLowerCase() === agent.address.toLowerCase());
  if (!me) {
    console.error(`${toLithoAddress(agent.address)} is not a signer of this vault.`);
    return 1;
  }
  if (me.type !== SignerType.AGENT) {
    console.error(`${toLithoAddress(agent.address)} is a signer but not SignerType.AGENT.`);
    return 1;
  }

  // 2. Read the envelope the humans granted, and respect it here rather than at the revert.
  const permission = snapshot.agents.find((a) => a.address.toLowerCase() === agent.address.toLowerCase())?.permission;
  if (!permission) {
    console.error("This agent has no permission envelope on this vault yet.");
    return 1;
  }
  if (!permission.enabled || !permission.canPropose) {
    console.error("This agent's envelope does not currently allow it to propose.");
    return 1;
  }
  const cap = await vault.agentAssetLimit(agent.address, "0x0000000000000000000000000000000000000000");
  if (cap.maxPerTx !== 0n && amount > cap.maxPerTx) {
    console.error(`${formatEther(amount)} LITHO is over this agent's per-transaction cap of ${formatEther(cap.maxPerTx)}.`);
    return 1;
  }

  console.log(`vault            ${toLithoAddress(snapshot.address)}`);
  console.log(`agent            ${toLithoAddress(agent.address)}`);
  console.log(`human cosigners  ${permission.minHumanCosigners} required before this can execute`);
  console.log(`sending          ${formatEther(amount)} LITHO -> ${toLithoAddress(TO)}`);

  if (!execute) {
    console.log("\nDry run. Nothing was sent. Re-run with --execute to propose it.");
    return 0;
  }

  // 3. Propose. A plain value transfer is selector 0x00000000 in the agent's selector allowlist,
  //    not an ERC-20 `transfer`.
  const receipt = await (await vault.withSigner(agent).propose([callBuilders.native(TO, amount)])).wait();
  const id = proposalIdFromReceipt(receipt);
  console.log(`\nproposed #${id} in ${receipt.hash}`);

  // 4. Report what is still outstanding. The agent's own approval never counts toward the human
  //    minimum, so a bot should stop here and let its operators cosign.
  const details = await vault.proposalDetails(id);
  const humans = details.approvals.filter((a) => a.approved && a.type !== SignerType.AGENT).length;
  console.log(`state ${PROPOSAL_STATE_LABEL[details.state] ?? details.state}; ${humans} of ${permission.minHumanCosigners} human approvals so far`);
  console.log(details.state === ProposalState.READY ? "Ready to execute." : "Waiting on human cosigners — this agent cannot finish it alone.");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(`agent run failed: ${error.shortMessage ?? error.message}`);
    process.exit(2);
  },
);
