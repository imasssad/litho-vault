import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Contract, ContractFactory, HDNodeWallet, JsonRpcProvider, Wallet, id } from "ethers";
import { inject } from "vitest";
import { LithoVault, SignerType, VaultFactory, type SignerInfo } from "../src";

const here = path.dirname(fileURLToPath(import.meta.url));
const contractsDir = path.resolve(here, "../../contracts");
const MNEMONIC = "test test test test test test test test test test test junk";

export const addresses = inject("addresses");
export const provider = new JsonRpcProvider(inject("rpcUrl"), undefined, { staticNetwork: true, cacheTimeout: -1 });

/** Hardhat's funded development accounts. */
export function account(index: number): HDNodeWallet {
  return HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${index}`).connect(provider);
}

export const deployer = account(0);

export function artifact(file: string) {
  return JSON.parse(readFileSync(path.join(contractsDir, "artifacts/contracts", file), "utf8")) as { abi: unknown[]; bytecode: string };
}

export async function deployMock(name: string, args: unknown[] = []) {
  const { abi, bytecode } = artifact(`test/Mocks.sol/${name}.json`);
  const contract = await new ContractFactory(abi as never, bytecode, deployer).deploy(...args);
  await contract.waitForDeployment();
  return contract as Contract;
}

export function mock(name: string, address: string, runner = deployer) {
  return new Contract(address, artifact(`test/Mocks.sol/${name}.json`).abi as never, runner);
}

let saltCounter = 0;
export async function createVault(signers: SignerInfo[], threshold: number, minHuman = 1, fund = 0n) {
  const factory = new VaultFactory(addresses.factory, provider, deployer);
  const salt = id(`vault-${Date.now()}-${saltCounter++}`);
  const config = { signers, threshold, minHumanApprovals: minHuman, salt };
  const predicted = await factory.predictAddress(deployer.address, config);
  const receipt = await (await factory.create(config)).wait();
  const created = VaultFactory.createdFromReceipt(receipt);
  if (fund > 0n) await (await deployer.sendTransaction({ to: created.account, value: fund })).wait();
  return { vault: new LithoVault(created.account, { provider }), predicted, created };
}

export const keys = (...indexes: number[]) => indexes.map((i) => ({ address: account(i).address, type: SignerType.KEY }) as SignerInfo);

export async function increaseTime(seconds: number) {
  await provider.send("evm_increaseTime", [seconds]);
  await provider.send("evm_mine", []);
}

export async function latestTimestamp(): Promise<bigint> {
  return BigInt((await provider.getBlock("latest"))!.timestamp);
}

export const randomWallet = () => Wallet.createRandom();
