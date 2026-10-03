// Plans (and later verifies) moving a vault to a new Litho Vault version. Read-only: it signs
// nothing and holds no key. The signers propose each step themselves (New transaction → Load a
// prepared batch), so every call is reviewed, simulated and approved as usual.
//
//   NETWORK=mainnet VAULT=0x… NEW_FACTORY=0x… CREATOR=0x… \
//     TOKENS=0xToken,0xToken NFTS=0xNft:7 MULTI_TOKENS=0xMulti:1 FROM_BLOCK=<old factory block> \
//     npm run migrate -w @litho-vault/launch
//   NETWORK=mainnet PLAN=deployments/migrations/<file>.json npm run migrate -w @litho-vault/launch -- verify
//
// CREATOR is the account that will create the new vault (its address is part of the CREATE2
// address). SALT is optional: without it a random one is chosen and written to the plan.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { getAddress, isAddress } from "ethers";
import { LithoVault, VaultFactory, describeMigration, planMigration, verifyMigration, type Hex, type MigrationAssets, type MigrationPlan } from "@litho-vault/sdk";
import { connect, deploymentsDir, targetFromEnv } from "../src";

const env = (key: string) => process.env[key]?.trim() || undefined;
const addr = (key: string) => {
  const v = env(key);
  if (!v || !isAddress(v)) throw new Error(`Set ${key} to an address`);
  return getAddress(v);
};
const pairs = (key: string) =>
  (env(key) ?? "")
    .split(",")
    .filter(Boolean)
    .map((entry) => {
      const [a, n] = entry.split(":");
      if (!a || !isAddress(a) || !/^\d+$/.test(n ?? "")) throw new Error(`Invalid entry in ${key}: ${entry} (address:id)`);
      return { token: getAddress(a), id: BigInt(n!) };
    });

const json = (value: unknown) => `${JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`;
const revive = (text: string) => JSON.parse(text, (k, v) => (typeof v === "string" && /^\d+$/.test(v) && !["salt", "data"].includes(k) ? BigInt(v) : v)) as MigrationPlan;

const target = targetFromEnv();
const provider = await connect(target);
try {
  if (process.argv[2] === "verify") {
    const file = env("PLAN");
    if (!file) throw new Error("Set PLAN to the plan's JSON file");
    const plan = revive(await readFile(file, "utf8"));
    const result = await verifyMigration(new LithoVault(plan.source, { provider }), new LithoVault(plan.target, { provider }), provider, plan);
    console.log(result.differences.length ? `Settings that differ:\n${result.differences.map((d) => `  - ${d}`).join("\n")}` : "Settings: identical to the old vault's when planned");
    console.log(result.left.length ? `Still in the old vault:\n${result.left.map((b) => `  - ${b.asset}${b.tokenId !== undefined ? ` #${b.tokenId}` : ""}: ${b.amount}`).join("\n")}` : "Assets: everything planned has moved");
    if (!result.complete) process.exitCode = 1;
  } else {
    const vault = new LithoVault(addr("VAULT"), { provider });
    if (!(await vault.isVault())) throw new Error(`${vault.address} is not a Litho Vault`);
    const assets: MigrationAssets = {
      tokens: (env("TOKENS") ?? "").split(",").filter(Boolean).map((t) => {
        if (!isAddress(t)) throw new Error(`Invalid token in TOKENS: ${t}`);
        return getAddress(t);
      }),
      nfts: pairs("NFTS").map((p) => ({ token: p.token, tokenId: p.id })),
      multiTokens: pairs("MULTI_TOKENS"),
    };
    const salt = env("SALT");
    if (salt && !/^0x[0-9a-fA-F]{64}$/.test(salt)) throw new Error("SALT must be 32 bytes of hex");
    const plan = await planMigration(vault, provider, {
      factory: new VaultFactory(addr("NEW_FACTORY"), provider),
      creator: addr("CREATOR"),
      salt: salt as Hex | undefined,
      assets,
      fromBlock: Number(env("FROM_BLOCK") ?? 0),
    });
    const dir = path.join(deploymentsDir(), "migrations");
    await mkdir(dir, { recursive: true });
    const base = path.join(dir, `${target.label}-${plan.source}-${plan.block}`);
    await writeFile(`${base}.json`, json(plan));
    await writeFile(`${base}.md`, `${describeMigration(plan)}\n`);
    // One file per proposal, in the format New transaction → "Load a prepared batch" reads.
    for (const [i, step] of plan.steps.entries()) {
      await writeFile(`${base}.step-${i + 1}.json`, json({ vault: step.vault, title: step.title, calls: step.calls }));
    }
    console.log(describeMigration(plan));
    console.log(`\nWritten: ${base}.json, ${base}.md and ${plan.steps.length} step file(s)`);
    if (plan.blockers.length) process.exitCode = 1;
  }
} catch (error) {
  console.error(`Error: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  provider.destroy();
}
