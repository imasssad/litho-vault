// Lists every vault a chain carries, which is the first thing a migration needs and the one thing
// no screen can show: the app lists the vaults *you* signed for or imported, so on chain 9005 it
// shows three of the six that exist. Planning a migration from that view would quietly leave half
// the custody behind.
//
//   NETWORK=mainnet npm run inventory -w @litho-vault/launch
//   NETWORK=mainnet OUT=vault-inventory.json npm run inventory -w @litho-vault/launch
//
// Read-only: it signs nothing and needs no key. State is read live rather than taken from the
// creation event, because signers, threshold and balance all change after a vault is created and
// the event records only how it started.
//
// Every deployment record for the chain is walked, each factory from its own deploy block. A chain
// carries more than one once a release has been deployed, and on 9005 today the *superseded*
// factory is the one holding every live vault: reading the newest record alone would report an
// empty chain.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { formatEther, getAddress } from "ethers";
import { LithoVault, SIGNER_TYPE_LABEL, SignerType, VaultFactory, toLithoAddress, type SignerType as SignerTypeValue } from "@litho-vault/sdk";
import { connect, deploymentsDir, targetFromEnv } from "../src";

interface DeploymentRecord {
  file: string;
  chainId: number;
  deployBlock: number;
  factory: string;
  version: string;
}

/** Every record for this chain, oldest factory first. Mirrors the agent scanner deliberately. */
function records(label: string, chainId: number): DeploymentRecord[] {
  const dir = deploymentsDir();
  const prefix = `${label}-${chainId}`;
  const names = readdirSync(dir).filter((f) => f.endsWith(".json") && (f === `${prefix}.json` || f.startsWith(`${prefix}-`)));
  const out = names.map((f) => {
    const json = JSON.parse(readFileSync(path.join(dir, f), "utf8")) as {
      chainId: number;
      deployBlock: number;
      contracts: { factory: { address: string } };
    };
    return {
      file: f,
      chainId: Number(json.chainId),
      deployBlock: Number(json.deployBlock ?? 0),
      factory: getAddress(json.contracts.factory.address),
      version: f.replace(prefix, "").replace(/^-/, "").replace(/\.json$/, "") || "first",
    };
  });
  if (out.length === 0) throw new Error(`No deployment record for ${label} (chain ${chainId}) in ${dir}`);
  return out.sort((a, b) => a.deployBlock - b.deployBlock);
}

const target = targetFromEnv();
const provider = await connect(target);
try {
  const found = records(target.label, target.chainId);
  for (const r of found) {
    if (r.chainId !== target.chainId) throw new Error(`${r.file} is chain ${r.chainId}, not ${target.chainId}`);
  }
  const head = await provider.getBlockNumber();
  console.log(`chain ${target.chainId}  head ${head}  ${found.length} factory(ies) recorded\n`);

  const rows = [];
  const seen = new Set<string>();
  const unreadable: { address: string; why: string }[] = [];
  for (const r of found) {
    const factory = new VaultFactory(r.factory, provider);
    const created = await factory.createdVaults(r.deployBlock, head);
    console.log(`factory ${r.factory}  (${r.file})  ${created.length} vault(s) since block ${r.deployBlock}`);
    for (const event of created) {
      const address = getAddress(event.account);
      if (seen.has(address.toLowerCase())) continue;
      seen.add(address.toLowerCase());

      // Live state: the creation event says how the vault started, not how it stands today.
      let snapshot;
      try {
        snapshot = await new LithoVault(address, { provider }).snapshot();
      } catch (error) {
        // An address the enumeration found but this tooling cannot read is reported, never
        // dropped: a migration that silently skipped one would leave its funds behind.
        unreadable.push({ address, why: (error as Error).message });
        continue;
      }
      rows.push({
        address,
        litho: toLithoAddress(address),
        factory: r.factory,
        factoryVersion: r.version,
        createdBlock: event.blockNumber,
        balanceWei: snapshot.balance.toString(),
        balance: formatEther(snapshot.balance),
        threshold: Number(snapshot.threshold),
        minHumanApprovals: Number(snapshot.minHumanApprovals),
        humans: Number(snapshot.counts.humans),
        agents: Number(snapshot.counts.agents),
        guardians: Number(snapshot.counts.guardians),
        signers: snapshot.signers.map((s) => ({ address: s.address, type: SIGNER_TYPE_LABEL[s.type as SignerTypeValue] })),
        // What the planner needs for TOKENS=: every asset this vault has a limit on. A token held
        // with no limit set will not appear here, so the signers still confirm the list.
        limitedAssets: snapshot.limitedAssets.map((a) => a.asset),
        targetAllowlistEnabled: snapshot.targetAllowlistEnabled,
        frozen: snapshot.freeze.frozen,
        defaultDelay: snapshot.defaultDelay.toString(),
        configEpoch: snapshot.configEpoch.toString(),
      });
    }
  }

  rows.sort((a, b) => Number(BigInt(b.balanceWei) - BigInt(a.balanceWei)));
  const total = rows.reduce((n, r) => n + BigInt(r.balanceWei), 0n);

  console.log(`\n${rows.length} vault(s), ${formatEther(total)} LITHO in total\n`);
  for (const r of rows) {
    console.log(r.address);
    console.log(`  ${r.litho}`);
    console.log(
      `  ${r.balance} LITHO · ${r.threshold} of ${r.humans} human(s)` +
        `${r.agents > 0 ? ` · ${r.agents} agent(s)` : ""}` +
        `${r.minHumanApprovals > 0 ? ` · min ${r.minHumanApprovals} human` : ""}`,
    );
    console.log(`  from ${r.factory} (${r.factoryVersion}) at block ${r.createdBlock}`);
    // The three things that change how this vault's migration is planned.
    const notes = [
      r.frozen ? "FROZEN — the planner refuses while a freeze is active" : null,
      r.targetAllowlistEnabled ? "allow list on — the new vault and asset contracts must be added first" : null,
      r.limitedAssets.length > 0 ? `tokens to list in TOKENS=: ${r.limitedAssets.join(",")}` : null,
    ].filter(Boolean);
    for (const note of notes) console.log(`  ${note}`);
  }

  const out = process.env.OUT?.trim();
  if (out) {
    const report = {
      scannedAt: new Date().toISOString(),
      chainId: target.chainId,
      headBlock: head,
      factories: found.map((r) => ({ factory: r.factory, record: r.file, deployBlock: r.deployBlock })),
      totalWei: total.toString(),
      total: formatEther(total),
      vaults: rows,
      unreadable,
    };
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\nwrote ${out}`);
  }

  if (unreadable.length > 0) {
    console.error(`\n${unreadable.length} address(es) could not be read as a Litho vault:`);
    for (const u of unreadable) console.error(`  ${u.address}: ${u.why}`);
    process.exit(2);
  }
} finally {
  provider.destroy();
}

// Keeps the SignerType import honest if the label table ever loses an entry.
void SignerType;
