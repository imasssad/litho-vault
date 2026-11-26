import { ZeroAddress, parseEther } from "ethers";
import { describe, expect, it, vi } from "vitest";
import { confirmPinnedWallet, flagAnnouncements } from "../src/browser";
import {
  LITHOSPHERE_MAINNET,
  accountInterface,
  chainFromEnv,
  chainGuardedProvider,
  decodeError,
  describeError,
  ensureChain,
  formatAmount,
  formatDuration,
  formatTimestamp,
  parseAmount,
  parseDuration,
  toHexChainId,
  type Eip1193Provider,
} from "../src";

function fakeWallet(initialChain: bigint, opts: { knowsChain?: boolean; refuseSwitch?: boolean } = {}) {
  let chain = initialChain;
  const calls: string[] = [];
  const provider: Eip1193Provider = {
    async request({ method, params }) {
      calls.push(method);
      if (method === "eth_chainId") return `0x${chain.toString(16)}`;
      if (method === "wallet_switchEthereumChain") {
        if (opts.refuseSwitch) return null;
        if (opts.knowsChain === false) {
          opts.knowsChain = true;
          throw Object.assign(new Error("unknown chain"), { code: 4902 });
        }
        chain = BigInt((params as { chainId: string }[])[0]!.chainId);
        return null;
      }
      if (method === "wallet_addEthereumChain") return null;
      return "ok";
    },
  };
  return { provider, calls, setChain: (c: bigint) => (chain = c) };
}

describe("chain enforcement", () => {
  it("switches, adds unknown chains, and throws if the wallet stays elsewhere", async () => {
    const a = fakeWallet(1n);
    await ensureChain(a.provider, LITHOSPHERE_MAINNET);
    expect(a.calls).toContain("wallet_switchEthereumChain");

    const b = fakeWallet(1n, { knowsChain: false });
    await ensureChain(b.provider, LITHOSPHERE_MAINNET);
    expect(b.calls).toContain("wallet_addEthereumChain");

    const c = fakeWallet(1n, { refuseSwitch: true });
    await expect(ensureChain(c.provider, LITHOSPHERE_MAINNET)).rejects.toThrow(/chain 1, not Lithosphere Mainnet/);
  });

  it("refuses to sign on the wrong chain and disables eth_sign", async () => {
    const w = fakeWallet(9005n);
    const guarded = chainGuardedProvider(w.provider, LITHOSPHERE_MAINNET);
    expect(await guarded.request({ method: "eth_signTypedData_v4", params: [] })).toBe("ok");
    w.setChain(1n);
    await expect(guarded.request({ method: "eth_sendTransaction", params: [] })).rejects.toThrow(/Refusing to sign/);
    expect(await guarded.request({ method: "eth_blockNumber" })).toBe("ok");
    w.setChain(9005n);
    await expect(guarded.request({ method: "eth_sign", params: [] })).rejects.toThrow(/disabled/);
  });

  it("uses the correct hex chain ID for Lithosphere (the vendor code had 0x2325, which is chain 8997)", () => {
    expect(toHexChainId(LITHOSPHERE_MAINNET.id)).toBe("0x232d");
    expect(Number.parseInt("0x2325", 16)).toBe(8997);
  });

  it("builds chain configs from environment values and rejects bad input", () => {
    const local = chainFromEnv({ CHAIN_ID: "31337", RPC_URL: "http://127.0.0.1:8545", FACTORY: "0x5FbDB2315678afecb367f032d93F642f64180aa3" });
    expect(local.id).toBe(31337);
    expect(local.contracts?.factory).toBe("0x5FbDB2315678afecb367f032d93F642f64180aa3");
    expect(chainFromEnv({}).rpcUrl).toBe(LITHOSPHERE_MAINNET.rpcUrl);
    expect(() => chainFromEnv({ CHAIN_ID: "x" })).toThrow(/Invalid chain ID/);
    expect(() => chainFromEnv({ CHAIN_ID: "5", RPC_URL: "javascript:alert(1)" })).toThrow(/Invalid RPC URL/);
    expect(() => chainFromEnv({ FACTORY: "0x123" })).toThrow(/Invalid address/);
    // The explorer URL becomes links: no javascript:, data: or attribute-breaking characters.
    expect(() => chainFromEnv({ EXPLORER_URL: "javascript:alert(1)" })).toThrow(/Invalid explorer URL/);
    expect(() => chainFromEnv({ EXPLORER_URL: 'https://x.io/" onmouseover="' })).toThrow(/Invalid explorer URL/);
    expect(chainFromEnv({ EXPLORER_URL: "https://lithoscan.ai" }).explorerUrl).toBe("https://lithoscan.ai");
  });
});

describe("wallet errors", () => {
  // What ethers throws for a wallet error it does not recognise.
  const coalesced = (error: { code: number; message: string; data?: unknown }) =>
    Object.assign(new Error("could not coalesce error"), { code: "UNKNOWN_ERROR", shortMessage: "could not coalesce error", error, payload: { method: "eth_sendTransaction" } });

  it("shows the wallet's own message instead of \"could not coalesce error\"", () => {
    const busy = "Another request is already waiting in the Thanos popup - approve or reject it first.";
    expect(describeError(coalesced({ code: -32002, message: busy }))).toBe(busy);
    expect(describeError(coalesced({ code: 4001, message: "User rejected the request" }))).toBe("Request rejected in the wallet");
  });

  it("decodes revert data the wallet quotes in its message", () => {
    const data = accountInterface.encodeErrorResult("NotAuthorized", []);
    const message = `execution reverted (unknown custom error) (action="estimateGas", data="${data}", reason=null)`;
    expect(describeError(coalesced({ code: -32603, message }))).toBe("This account is not allowed to do that on this vault");
  });
});

describe("wallet discovery spoofing checks", () => {
  const provider = { request: async () => null };
  const icon = "data:image/png;base64,AAAA";
  it("flags duplicate identifiers, impostor names, remote icons and hidden characters", () => {
    const wallets = flagAnnouncements([
      { info: { uuid: "3b2d3c7e-6f1a-4a8e-9c1d-0e5f6a7b8c9d", name: "Thanos Wallet", icon, rdns: "fi.thanos.wallet" }, provider },
      { info: { uuid: "4b2d3c7e-6f1a-4a8e-9c1d-0e5f6a7b8c9d", name: "Thanos Wallet", icon, rdns: "fi.thanos.wallet" }, provider },
      { info: { uuid: "5b2d3c7e-6f1a-4a8e-9c1d-0e5f6a7b8c9d", name: "Thanos Pro", icon: "https://evil.example/i.png", rdns: "com.evil" }, provider },
      { info: { uuid: "6b2d3c7e-6f1a-4a8e-9c1d-0e5f6a7b8c9d", name: "Meta‮Mask", icon, rdns: "io.metamask" }, provider },
      { info: { uuid: "7b2d3c7e-6f1a-4a8e-9c1d-0e5f6a7b8c9d", name: "Rabby", icon, rdns: "io.rabby" }, provider },
      { info: { uuid: "not-a-uuid", name: "X", icon, rdns: "x" }, provider },
    ]);
    expect(wallets[0]!.flags.join()).toMatch(/2 extensions claim to be fi.thanos.wallet/);
    expect(wallets[2]!.flags.join()).toMatch(/Calls itself Thanos Pro but identifies as com.evil/);
    expect(wallets[2]!.flags.join()).toMatch(/Icon is not an inline image/);
    expect(wallets[3]!.flags.join()).toMatch(/hidden characters/);
    expect(wallets[4]!.flags).toEqual([]);
    expect(wallets[5]!.flags).toEqual(expect.arrayContaining(["Invalid announcement id", "Invalid wallet identifier"]));
  });

  it("treats a different-case rdns as a second claim on the pinned wallet", async () => {
    const pinned = { uuid: "3b2d3c7e-6f1a-4a8e-9c1d-0e5f6a7b8c9d", name: "MetaMask", icon, rdns: "io.metamask" };
    const impostor = { ...pinned, uuid: "4b2d3c7e-6f1a-4a8e-9c1d-0e5f6a7b8c9d", rdns: "IO.MetaMask" };
    const page = new EventTarget();
    page.addEventListener("eip6963:requestProvider", () => {
      for (const info of [pinned, impostor]) page.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info, provider } }));
    });
    vi.stubGlobal("window", Object.assign(page, { setTimeout, clearTimeout }));
    try {
      await expect(confirmPinnedWallet({ uuid: pinned.uuid, rdns: pinned.rdns }, 10)).rejects.toThrow(/Another extension now claims to be io.metamask/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("formatting", () => {
  it("parses and formats amounts and durations", () => {
    expect(parseAmount("1,234.5")).toBe(1_234_500_000_000_000_000_000n);
    expect(() => parseAmount("1e5")).toThrow();
    expect(() => parseAmount("0.1234567", 6)).toThrow(/At most 6/);
    expect(formatAmount(1_234_500_000_000_000_000_000n)).toBe("1,234.5");
    expect(parseDuration("2d")).toBe(172_800);
    expect(parseDuration("90m")).toBe(5_400);
    expect(() => parseDuration("soon")).toThrow();
    expect(formatDuration(90_061)).toBe("1 day 1 hour");
    expect(formatDuration(0)).toBe("no delay");
  });

  it("accepts commas only as thousands separators", () => {
    expect(parseAmount("1,234,567.25", 2)).toBe(123_456_725n);
    expect(parseAmount("12,345")).toBe(parseEther("12345"));
    for (const text of ["0,5", "1,5", "1,2,3", "1,23", ",123", "1234,567", "1,234,56"]) {
      expect(() => parseAmount(text)).toThrow(/period for decimals/);
    }
  });

  it("shows timestamps beyond what Date can hold as far future", () => {
    expect(formatTimestamp(0)).toBe("never");
    expect(formatTimestamp(86_400)).toBe("1970-01-02 00:00:00 UTC");
    expect(formatTimestamp(2n ** 64n - 1n)).toBe("far future");
    const timelock = decodeError(accountInterface.encodeErrorResult("TimelockActive", [2n ** 64n - 1n]));
    expect(timelock?.name).toBe("TimelockActive");
    expect(timelock?.message).toBe("The timelock is still running until far future");
  });

  it("shows limit errors for tokens in base units and for LITHO in LITHO", () => {
    const token = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
    const tx = decodeError(accountInterface.encodeErrorResult("TxLimitExceeded", [token, 2_000_000_000n, 1_000_000_000n]));
    expect(tx?.message).toBe(`Amount 2000000000 base units of token ${token} exceeds the per-transaction limit of 1000000000 base units`);
    const budget = decodeError(accountInterface.encodeErrorResult("BudgetExceeded", [token, 900n, 1_000n]));
    expect(budget?.message).toBe(`Daily budget for token ${token} exceeded (already spent 900 base units of 1000 base units today)`);
    const native = decodeError(accountInterface.encodeErrorResult("TxLimitExceeded", [ZeroAddress, parseEther("1.5"), parseEther("1")]));
    expect(native?.message).toBe("Amount 1.5 of LITHO exceeds the per-transaction limit of 1.0");
  });
});
