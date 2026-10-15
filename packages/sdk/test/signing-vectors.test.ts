/**
 * Shared LEP100-15 signing vectors for Litho Vault's EIP-712 profile, committed as
 * packages/contracts/conformance/lep100-15.signing-vectors.json for other implementations and
 * wallets to check against.
 *
 * Every value is computed twice: by the SDK (ethers' EIP-712 encoder, the same digest the account
 * contract computes — asserted by the contract tests) and by the plain encoding written out below
 * from the type strings. Signatures come from published key seeds (private key =
 * keccak256(utf8(seed))), so anyone can reproduce them; low-S, v = 27 or 28.
 *
 *   UPDATE_VECTORS=1 npx vitest run test/signing-vectors.test.ts   rewrite the file after a deliberate change
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AbiCoder,
  Interface,
  SigningKey,
  computeAddress,
  concat,
  getAddress,
  keccak256,
  parseEther,
  toUtf8Bytes,
  zeroPadValue,
} from "ethers";
import { approvalDigest, approvalTypedData, hashCall, hashCalls, recoverStrict, type Call, type Hex } from "../src";

const FILE = join(__dirname, "..", "..", "contracts", "conformance", "lep100-15.signing-vectors.json");
const coder = AbiCoder.defaultAbiCoder();

const DOMAIN_TYPE = "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";
const CALL_TYPE = "Call(address target,uint256 value,bytes data)";
const APPROVAL_TYPE = `Approval(uint256 proposalId,Call[] calls,bytes32 metadataHash,uint64 executableAt,uint64 validUntil,uint64 configEpoch)${CALL_TYPE}`;

const label = (text: string) => keccak256(toUtf8Bytes(text)) as Hex;
const addressOf = (text: string) => getAddress(`0x${label(text).slice(-40)}`);
const keySeed = (n: number) => `LEP100-15 test vector signer ${n}`;
const erc20 = new Interface(["function transfer(address,uint256)", "function approve(address,uint256)"]);

interface Input {
  name: string;
  description: string;
  chainId: bigint;
  account: string;
  proposalId: bigint;
  calls: Call[];
  metadataHash: Hex;
  executableAt: bigint;
  validUntil: bigint;
  configEpoch: bigint;
  signer: number;
}

const ZERO = `0x${"00".repeat(32)}` as Hex;
const MAX64 = 2n ** 64n - 1n;
const MAX256 = 2n ** 256n - 1n;
const vaultA = addressOf("LEP100-15 test vector account A");
const vaultB = addressOf("LEP100-15 test vector account B");
const alice = addressOf("LEP100-15 test vector recipient 1");
const token = addressOf("LEP100-15 test vector token");

const INPUTS: Input[] = [
  {
    name: "native-transfer-9005",
    description: "One LITHO transfer on Lithosphere Mainnet; no metadata, no expiry",
    chainId: 9005n,
    account: vaultA,
    proposalId: 1n,
    calls: [{ target: alice, value: parseEther("1.5"), data: "0x" }],
    metadataHash: ZERO,
    executableAt: 1_790_000_000n,
    validUntil: 0n,
    configEpoch: 0n,
    signer: 1,
  },
  {
    name: "native-transfer-700777",
    description: "The same proposal on Makalu (chain 700777): only the domain differs, and so does the digest",
    chainId: 700777n,
    account: vaultA,
    proposalId: 1n,
    calls: [{ target: alice, value: parseEther("1.5"), data: "0x" }],
    metadataHash: ZERO,
    executableAt: 1_790_000_000n,
    validUntil: 0n,
    configEpoch: 0n,
    signer: 1,
  },
  {
    name: "token-transfer-with-metadata-and-expiry",
    description: "An LEP100/ERC-20 transfer with a metadata hash, a timelocked start and an expiry, under configuration epoch 3",
    chainId: 9005n,
    account: vaultA,
    proposalId: 7n,
    calls: [{ target: token, value: 0n, data: erc20.encodeFunctionData("transfer", [alice, 250n * 10n ** 18n]) as Hex }],
    metadataHash: label("invoice 2026-0042"),
    executableAt: 1_790_086_400n,
    validUntil: 1_790_690_000n,
    configEpoch: 3n,
    signer: 2,
  },
  {
    name: "batch-of-three",
    description: "An atomic batch: LITHO transfer, token approval, and a call with value and calldata to another account",
    chainId: 9005n,
    account: vaultB,
    proposalId: 42n,
    calls: [
      { target: alice, value: 1n, data: "0x" },
      { target: token, value: 0n, data: erc20.encodeFunctionData("approve", [vaultA, MAX256]) as Hex },
      { target: vaultA, value: 10n ** 18n, data: "0xdeadbeef" },
    ],
    metadataHash: label("batch metadata"),
    executableAt: 1_790_000_000n,
    validUntil: 1_800_000_000n,
    configEpoch: 7n,
    signer: 3,
  },
  {
    name: "maximum-values",
    description: "Every integer at its maximum: proposal ID 2^256-1, value 2^256-1, times and epoch 2^64-1",
    chainId: 9005n,
    account: vaultB,
    proposalId: MAX256,
    calls: [{ target: alice, value: MAX256, data: "0x00" }],
    metadataHash: label("max"),
    executableAt: MAX64,
    validUntil: MAX64,
    configEpoch: MAX64,
    signer: 1,
  },
];

/** The EIP-712 encoding written out from the type strings, independent of ethers' encoder. */
function plain(input: Input) {
  const domainSeparator = keccak256(
    coder.encode(["bytes32", "bytes32", "bytes32", "uint256", "address"], [label(DOMAIN_TYPE), label("LithoVault"), label("1"), input.chainId, input.account]),
  );
  const callHashes = input.calls.map((c) => keccak256(coder.encode(["bytes32", "address", "uint256", "bytes32"], [label(CALL_TYPE), c.target, c.value, keccak256(c.data)])));
  const callsHash = keccak256(concat(callHashes));
  const structHash = keccak256(
    coder.encode(
      ["bytes32", "uint256", "bytes32", "bytes32", "uint64", "uint64", "uint64"],
      [label(APPROVAL_TYPE), input.proposalId, callsHash, input.metadataHash, input.executableAt, input.validUntil, input.configEpoch],
    ),
  );
  const digest = keccak256(concat(["0x1901", domainSeparator, structHash]));
  return { domainSeparator, callHashes, callsHash, structHash, digest };
}

function build() {
  const vectors = INPUTS.map((input) => {
    const p = plain(input);
    const key = new SigningKey(label(keySeed(input.signer)));
    const sig = key.sign(p.digest);
    return {
      name: input.name,
      description: input.description,
      domain: { name: "LithoVault", version: "1", chainId: input.chainId.toString(), verifyingContract: input.account },
      message: {
        proposalId: input.proposalId.toString(),
        calls: input.calls.map((c) => ({ target: c.target, value: c.value.toString(), data: c.data })),
        metadataHash: input.metadataHash,
        executableAt: input.executableAt.toString(),
        validUntil: input.validUntil.toString(),
        configEpoch: input.configEpoch.toString(),
      },
      expected: { ...p },
      signer: { keySeed: keySeed(input.signer), address: computeAddress(key.publicKey) },
      signature: { r: sig.r, s: sig.s, v: sig.v, bytes: sig.serialized },
    };
  });

  // Signatures a conforming verifier must refuse.
  const base = vectors[0]!;
  const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const highS = zeroPadValue(`0x${(n - BigInt(base.signature.s)).toString(16)}`, 32);
  const negative = [
    {
      name: "high-s",
      description: "native-transfer-9005's signature with s replaced by n - s and v flipped: the same signer recovers from it, but high-S must be rejected (malleability)",
      digest: base.expected.digest,
      signature: concat([base.signature.r, highS, base.signature.v === 27 ? "0x1c" : "0x1b"]),
      reject: true,
    },
    {
      name: "cross-chain",
      description: "native-transfer-9005's signature presented for native-transfer-700777: it recovers to a different address, so it is not the signer's approval",
      digest: vectors[1]!.expected.digest,
      signature: base.signature.bytes,
      reject: true,
    },
  ];

  return {
    standard: "LEP100-15",
    profile: "Litho Vault EIP-712 profile, version 1 (docs/LEP100_15_EVM_PROFILE.md)",
    status: "Proposed to the LEP100-15 standard owners; not agreed yet",
    types: {
      EIP712Domain: DOMAIN_TYPE,
      Call: CALL_TYPE,
      Approval: APPROVAL_TYPE,
      typehashes: { EIP712Domain: label(DOMAIN_TYPE), Call: label(CALL_TYPE), Approval: label(APPROVAL_TYPE) },
    },
    keys: "privateKey = keccak256(utf8(signer.keySeed)); test keys only, never fund them",
    vectors,
    negative,
  };
}

describe("LEP100-15 shared signing vectors", () => {
  const built = build();

  it("the SDK (ethers' EIP-712 encoder) produces the same hashes as the plain encoding", () => {
    for (const input of INPUTS) {
      const p = plain(input);
      expect(input.calls.map(hashCall)).toEqual(p.callHashes);
      expect(hashCalls(input.calls)).toBe(p.callsHash);
      const typed = approvalTypedData(input.chainId, input.account as Hex, { id: input.proposalId, metadataHash: input.metadataHash, executableAt: input.executableAt, validUntil: input.validUntil, configEpoch: input.configEpoch, callsHash: p.callsHash }, input.calls);
      expect(approvalDigest(typed), input.name).toBe(p.digest);
    }
  });

  it("each signature recovers to its signer; the negative cases are refused", () => {
    for (const v of built.vectors) {
      expect(recoverStrict(v.expected.digest as Hex, v.signature.bytes as Hex), v.name).toBe(v.signer.address);
      expect(BigInt(v.signature.s) <= 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n).toBe(true);
    }
    const [highS, crossChain] = built.negative;
    // The high-S form is a valid secp256k1 signature of the same key, so plain recovery accepts it; strict recovery must not.
    expect(recoverStrict(highS!.digest as Hex, highS!.signature as Hex)).toBeNull();
    expect(recoverStrict(crossChain!.digest as Hex, crossChain!.signature as Hex)).not.toBe(built.vectors[0]!.signer.address);
    expect(built.vectors[0]!.expected.digest).not.toBe(built.vectors[1]!.expected.digest);
  });

  it("the committed vectors file is current", () => {
    const text = `${JSON.stringify(built, null, 2)}\n`;
    if (process.env.UPDATE_VECTORS === "1") writeFileSync(FILE, text);
    expect(readFileSync(FILE, "utf8")).toBe(text);
  });
});
