import { Interface, parseEther } from "ethers";
import { describe, expect, it } from "vitest";
import { AIBlock, ProposalState, ProposalStatus, Registry, SignerType, type ProposalDetails } from "@litho-vault/sdk";
import {
  AccountMismatchError,
  accountProblem,
  isMobileBrowser,
  isThanosWalletName,
  parseCallBatch,
  mapLimited,
  connectInjected,
  requireThanosPeer,
  buildCall,
  buildCalls,
  configFromEnv,
  explainReadiness,
  loadLastWallet,
  memoryStore,
  parseArg,
  reconnectInjected,
  saveLastWallet,
  sanitizeUserData,
  signerFor,
  syncAccounts,
  thanosAppLink,
  thanosAppStore,
  mobilePlatform,
  THANOS_PLAY_URL,
  THANOS_APP_STORE_URL,
  THANOS_SITE_URL,
  USER_DATA_LIMITS,
  type WalletSession,
} from "../src";

const A = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const B = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

describe("configuration", () => {
  it("reads the chain, contracts and known tokens from environment values", () => {
    const cfg = configFromEnv(
      { VITE_CHAIN_ID: "31337", VITE_RPC_URL: "http://127.0.0.1:8545", VITE_FACTORY: A, VITE_KNOWN_TOKENS: `${B}:USDX:6`, VITE_INDEXER_URL: "https://indexer.example" },
      "VITE_",
    );
    expect(cfg.chain.id).toBe(31337);
    expect(cfg.knownContracts).toEqual([{ address: A, label: "Litho Vault factory", kind: "system", source: "system" }]);
    expect(cfg.knownTokens[0]).toMatchObject({ address: B, symbol: "USDX", decimals: 6 });
    expect(configFromEnv({}, "VITE_").chain.id).toBe(9005);
  });

  it("adds the built-in Lithosphere list for the chain, and configured entries on top", () => {
    const wlitho = "0x599a7E135f1790ae117b4EdDc0422D24Bc766161";
    const bridge = "0xD8b64FE917EB63f4e4c68B0d97d0aAC07c65B98E";
    const cfg = configFromEnv(
      { VITE_CHAIN_ID: "700777", VITE_FACTORY: A, VITE_KNOWN_TOKENS: `${wlitho}:WL:18`, VITE_KNOWN_CONTRACTS: `${B}:Payroll router, ${A}:Not the factory` },
      "VITE_",
    );
    expect(cfg.knownTokens.length).toBe(10);
    expect(cfg.knownTokens.find((t) => t.address === wlitho)?.symbol).toBe("WL"); // configuration wins over the built-in list
    expect(cfg.knownContracts).toContainEqual({ address: bridge, label: "MultX bridge (Makalu -> Kamet)", kind: "contract", source: "ecosystem" });
    expect(cfg.knownContracts).toContainEqual({ address: B, label: "Payroll router", kind: "contract", source: "configured" });
    // A configured label never renames a Litho Vault system contract.
    expect(cfg.knownContracts.filter((c) => c.address === A)).toEqual([{ address: A, label: "Litho Vault factory", kind: "system", source: "system" }]);
    expect(cfg.ecosystemSource).toMatch(/makalu/);
    // Mainnet builds never carry testnet tokens. Mainnet's own list holds three entries, and two
    // of them — LAX and DGN — are native LithoVM tokens, verified through the gateway and carried
    // as lithic-ft rather than erc20: nothing may build an ERC-20 transfer for an address that
    // holds no EVM code. The explorer types both of them LEP100, so the kind cannot come from there.
    expect(configFromEnv({}, "VITE_").knownTokens.map((t) => [t.symbol, t.kind])).toEqual([
      ["LAX", "lithic-ft"],
      ["WLITHO", "erc20"],
      ["DGN", "lithic-ft"],
    ]);
    const makaluAddresses = new Set(cfg.knownTokens.map((t) => t.address));
    expect(configFromEnv({}, "VITE_").knownTokens.some((t) => makaluAddresses.has(t.address))).toBe(false);
  });

  it("rejects malformed values instead of silently continuing", () => {
    expect(() => configFromEnv({ VITE_KNOWN_TOKENS: "0x12:X:6" }, "VITE_")).toThrow(/KNOWN_TOKENS/);
    expect(() => configFromEnv({ VITE_INDEXER_URL: "ftp://x" }, "VITE_")).toThrow(/indexer/);
    // A path on the app's own origin (the proxy serves the API there); never protocol-relative.
    expect(configFromEnv({ VITE_INDEXER_URL: "/indexer" }, "VITE_").indexerUrl).toBe("/indexer");
    expect(() => configFromEnv({ VITE_INDEXER_URL: "//evil.example" }, "VITE_")).toThrow(/indexer/);
    expect(() => configFromEnv({ VITE_INDEXER_URL: "indexer" }, "VITE_")).toThrow(/indexer/);
    expect(() => configFromEnv({ VITE_KNOWN_CONTRACTS: `${A}` }, "VITE_")).toThrow(/KNOWN_CONTRACTS/);
    expect(() => configFromEnv({ VITE_KNOWN_CONTRACTS: `${A}:Pay\u202eroll` }, "VITE_")).toThrow(/KNOWN_CONTRACTS/);
  });
});

describe("stored user data", () => {
  it("drops invalid entries, duplicates and hidden characters", () => {
    const data = sanitizeUserData({
      vaults: [
        { address: A, name: "Main‮", chainId: 9005, addedAt: 1 },
        { address: A.toLowerCase(), name: "dup", chainId: 9005 },
        { address: A, name: "other chain", chainId: 1 },
        { address: "0x123", name: "bad", chainId: 9005 },
      ],
      contacts: [{ address: B, label: "Payroll" }, { address: B, label: "" }],
      abis: [{ address: A, abi: "not an abi" }, { address: B, abi: new Interface(["function f()"]).formatJson() }],
    });
    expect(data.vaults.map((v) => [v.name, v.chainId])).toEqual([["Main", 9005], ["other chain", 1]]);
    expect(data.contacts).toEqual([{ address: B, label: "Payroll" }]);
    expect(data.abis).toHaveLength(1);
    expect(sanitizeUserData(null)).toEqual({ vaults: [], contacts: [], abis: [] });
    // A crafted file cannot grow the lists without bound.
    const many = Array.from({ length: 5_000 }, (_, i) => ({ address: `0x${(i + 1).toString(16).padStart(40, "0")}`, label: `c${i}` }));
    expect(sanitizeUserData({ contacts: many }).contacts).toHaveLength(USER_DATA_LIMITS.contacts);
  });

  it("remembers only the wallet kind and identifier, and validates it on load", async () => {
    const store = memoryStore();
    await saveLastWallet(store, { kind: "injected", rdns: "fi.thanos.wallet" });
    expect(await loadLastWallet(store)).toEqual({ kind: "injected", rdns: "fi.thanos.wallet" });
    await store.setItem("litho-vault:last-wallet:v1", JSON.stringify({ kind: "injected", rdns: "<script>" }));
    expect(await loadLastWallet(store)).toBeNull();
    await saveLastWallet(store, null);
    expect(await loadLastWallet(store)).toBeNull();
  });
});

describe("silent reconnect", () => {
  const wallet = (accounts: string[], chainId = "0x7a69") => ({
    info: { name: "Thanos Wallet", rdns: "fi.thanos.wallet", icon: "" },
    flags: [],
    provider: {
      async request({ method }: { method: string }) {
        if (method === "eth_accounts") return accounts;
        if (method === "eth_chainId") return chainId;
        if (method === "eth_requestAccounts") throw new Error("must not prompt");
        return null;
      },
    },
  });
  const chain = { id: 31337, name: "Local", rpcUrl: "http://127.0.0.1:8545", nativeCurrency: { name: "L", symbol: "L", decimals: 18 } };

  it("reconnects without prompting when exactly one wallet claims the identity", async () => {
    expect((await reconnectInjected([wallet([A])], "fi.thanos.wallet", chain))?.address).toBe(A);
  });

  it("refuses when two wallets claim it, when locked, or on another chain", async () => {
    expect(await reconnectInjected([wallet([A]), wallet([B])], "fi.thanos.wallet", chain)).toBeNull();
    expect(await reconnectInjected([wallet([])], "fi.thanos.wallet", chain)).toBeNull();
    expect(await reconnectInjected([wallet([A], "0x1")], "fi.thanos.wallet", chain)).toBeNull();
  });
});

describe("wallet account changes", () => {
  const chain = { id: 31337, name: "Local", rpcUrl: "http://127.0.0.1:8545", nativeCurrency: { name: "L", symbol: "L", decimals: 18 } };
  // A wallet connected to this site with `connected` (eth_accounts), whatever it announces.
  const session = (connected: string[], address = A): WalletSession => ({
    kind: "walletconnect",
    name: "Thanos Wallet",
    icon: null,
    address,
    flags: [],
    disconnect: async () => undefined,
    provider: {
      async request({ method }: { method: string }) {
        if (method === "eth_accounts") return connected.map((a) => a.toLowerCase());
        if (method === "eth_chainId") return "0x7a69";
        return null;
      },
    },
  });

  it("follows eth_accounts, not the announcement, and flags a wallet announcing another account", async () => {
    // Thanos Wallet's extension announces the popup's active account but keeps this site on the approved one.
    const s = await syncAccounts(session([A]), [B]);
    expect(s?.address).toBe(A);
    expect(s?.announcedAccount).toBe(B);
    expect(accountProblem(s!)).toMatch(/is set to litho1.+but this site is connected to litho1/);
    await expect(signerFor(s!, chain)).rejects.toBeInstanceOf(AccountMismatchError);
    // Switching the wallet back clears it.
    const back = await syncAccounts(s!, [A]);
    expect(back?.announcedAccount).toBeNull();
    expect(accountProblem(back!)).toBeNull();
    expect(await (await signerFor(back!, chain)).getAddress()).toBe(A);
  });

  it("moves to the account the wallet really switched to, and ends the session when it disconnects", async () => {
    const s = session([B]);
    expect((await syncAccounts(s, [B]))?.address).toBe(B);
    expect(await syncAccounts(session([]), [])).toBeNull();
    const same = session([A]);
    expect(await syncAccounts(same, [A])).toBe(same);
  });

  it("refuses to sign for an account the wallet no longer has connected, and names the one it has", async () => {
    const error = await signerFor(session([B]), chain).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccountMismatchError);
    expect((error as AccountMismatchError).message).toMatch(/now signs here with litho1/);
    expect((error as AccountMismatchError).session?.address).toBe(B);
    const gone = await signerFor(session([]), chain).catch((e: unknown) => e);
    expect((gone as AccountMismatchError).session).toBeNull();
  });
});

describe("phones", () => {
  it("tells phone and tablet browsers from desktop ones", () => {
    expect(isMobileBrowser("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1")).toBe(true);
    expect(isMobileBrowser("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36")).toBe(true);
    // iPadOS asks for the desktop site: a Mac user agent, but with touch.
    expect(isMobileBrowser("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15", 5)).toBe(true);
    expect(isMobileBrowser("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15", 0)).toBe(false);
    expect(isMobileBrowser("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36")).toBe(false);
  });

  it("links to the Thanos Wallet app: to pair with a WalletConnect URI, or just to open it", () => {
    const uri = "wc:abc@2?relay-protocol=irn&symKey=xyz";
    expect(thanosAppLink(uri)).toBe(`thanoswallet://wc?uri=${encodeURIComponent(uri)}`);
    expect(decodeURIComponent(new URL(thanosAppLink(uri)).searchParams.get("uri")!)).toBe(uri);
    expect(thanosAppLink()).toBe("thanoswallet://wc");
  });

  it("offers the one store the visitor can install from, not both", () => {
    const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
    const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36";
    const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15";
    const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36";

    expect(mobilePlatform(ANDROID)).toBe("android");
    expect(mobilePlatform(IPHONE)).toBe("ios");
    // An iPad asking for the desktop site can install from the App Store and cannot install an
    // APK, so it counts as iOS — the same Mac-with-touch case isMobileBrowser treats as a phone.
    expect(mobilePlatform(MAC, 5)).toBe("ios");
    expect(mobilePlatform(MAC, 0)).toBe("other");
    expect(mobilePlatform(WINDOWS)).toBe("other");

    expect(thanosAppStore("android").href).toBe(THANOS_PLAY_URL);
    expect(thanosAppStore("ios").href).toBe(THANOS_APP_STORE_URL);
    expect(thanosAppStore("other").href).toBe(THANOS_SITE_URL);
    // Every link is absolute and https, because these are rendered into an anchor the page opens
    // in a new tab; a bare "thanos.fi" would resolve against lithovault.ai and go nowhere.
    for (const p of ["android", "ios", "other"] as const) {
      expect(thanosAppStore(p).href).toMatch(/^https:\/\//);
      expect(thanosAppStore(p).label.length).toBeGreaterThan(0);
    }
    // The Play listing installs the same package as the direct APK on thanos.fi.
    expect(THANOS_PLAY_URL).toContain("id=ai.thanos.wallet");
  });
});

describe("batch drafts", () => {
  const registry = { tokenInfo: async () => ({ address: B, kind: "erc20", symbol: "USDX", name: "USDX", decimals: 6 }) } as unknown as Registry;
  const ctx = { vault: A, registry };

  it("builds calls from form input with the token's decimals", async () => {
    expect(await buildCall({ id: "1", kind: "native", to: B, amount: "1.5" }, ctx)).toEqual({ target: B, value: parseEther("1.5"), data: "0x" });
    const token = await buildCall({ id: "2", kind: "token", token: B, to: A, amount: "2.5" }, ctx);
    expect(token.data.slice(-8)).toBe((2_500_000).toString(16).padStart(8, "0"));
    const contract = await buildCall(
      { id: "3", kind: "contract", target: B, abi: "function set(uint256 x, address who, bool on, uint256[] list)", fn: "set(uint256,address,bool,uint256[])", args: ["5", A, "true", "[1,2]"], value: "" },
      ctx,
    );
    expect(contract.data.startsWith(new Interface(["function set(uint256,address,bool,uint256[])"]).getFunction("set")!.selector)).toBe(true);
  });

  it("reports which call and field is wrong", async () => {
    await expect(buildCalls([{ id: "1", kind: "native", to: B, amount: "1" }, { id: "2", kind: "native", to: "0xbad", amount: "1" }], ctx)).rejects.toThrow(/Call #2: Recipient/);
    await expect(buildCall({ id: "1", kind: "native", to: B, amount: "one" }, ctx)).rejects.toThrow(/number/);
    await expect(buildCall({ id: "1", kind: "raw", target: B, data: "0xabc", value: "" }, ctx)).rejects.toThrow(/whole bytes/);
    const param = new Interface(["function f(bool b)"]).getFunction("f")!.inputs[0]!;
    expect(() => parseArg(param, "yes")).toThrow(/true or false/);
  });
});

describe("readiness explanations", () => {
  const base = (over: Partial<ProposalDetails["status"]>, state: ProposalState, executableAt = 0n): ProposalDetails => ({
    proposal: { id: 1n, proposer: A, status: ProposalStatus.PENDING, configEpoch: 1n, createdAt: 0n, executableAt, validUntil: 0n, callsHash: "0x", metadataHash: "0x" },
    calls: [],
    spends: [],
    state,
    approvals: [{ signer: A, type: SignerType.KEY, approved: true }],
    status: { humanApprovals: 1n, agentApprovals: 0n, requiredApprovals: 2n, requiredHumanApprovals: 1n, aiBlock: AIBlock.OK, thresholdMet: false, ...over },
    assessment: null,
    digest: "0x",
    deviceHashes: { domainHash: "0x", messageHash: "0x" },
  });

  it("lists every missing condition", () => {
    const r = explainReadiness(base({ aiBlock: AIBlock.MISSING, requiredHumanApprovals: 2n }, ProposalState.PENDING, 7300n), 100n);
    expect(r.ready).toBe(false);
    expect(r.reasons).toEqual([
      "Needs 1 more approval (1 of 2)",
      "Needs 1 more human approval",
      "Needs a valid AI assessment (or unanimous human approval if the vault allows override)",
      "Timelock: executable in 2 hours",
    ]);
  });

  it("is ready only in the READY state and explains terminal states", () => {
    expect(explainReadiness(base({ humanApprovals: 2n, thresholdMet: true }, ProposalState.READY), 100n)).toMatchObject({ ready: true, reasons: [] });
    expect(explainReadiness(base({}, ProposalState.STALE), 100n).reasons[0]).toMatch(/configuration changed/);
  });
});

// Browser wallets are no longer filtered -- any extension the browser announces can sign in.
// WalletConnect is deliberately NOT opened with them: a WalletConnect session negotiates its
// chains at pairing time and many wallets will not take wallet_addEthereumChain over one, so a
// wallet that does not already carry Lithosphere could pair and then be unable to reach it. The
// peer check below is what keeps that path to the wallet that does.
describe("WalletConnect sign-in is Thanos Wallet only", () => {
  it("accepts the names Thanos Wallet reports over WalletConnect and nothing else", () => {
    expect(isThanosWalletName("Thanos Wallet")).toBe(true);
    expect(isThanosWalletName("Thanos Wallet (Desktop)")).toBe(true);
    expect(isThanosWalletName("MetaMask Wallet")).toBe(false);
    expect(isThanosWalletName("Thanos WalletX")).toBe(false);
    expect(isThanosWalletName("Not Thanos Wallet")).toBe(false);
  });

  it("disconnects any other WalletConnect wallet", async () => {
    let disconnected = false;
    const other = { wallet: { name: "Trust Wallet" }, disconnect: async () => void (disconnected = true) };
    await expect(requireThanosPeer(other)).rejects.toThrow(/Only Thanos Wallet/);
    expect(disconnected).toBe(true);
    const thanos = { wallet: { name: "Thanos Wallet" }, disconnect: async () => undefined };
    await expect(requireThanosPeer(thanos)).resolves.toBe(thanos);
  });
});

describe("connecting a browser wallet that does not know Lithosphere", () => {
  const CHAIN = { id: 9005, name: "Lithosphere Mainnet", rpcUrl: "https://rpc-mainnet.litho.ai", nativeCurrency: { name: "Lithosphere", symbol: "LITHO", decimals: 18 } };
  const ACCOUNT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

  /** A wallet sitting on `chainId` that answers `switchError` to a switch request. */
  function wallet(chainId: number, switchError?: { code?: number }) {
    const seen: string[] = [];
    const provider = {
      async request({ method }: { method: string }) {
        seen.push(method);
        if (method === "eth_requestAccounts" || method === "eth_accounts") return [ACCOUNT];
        if (method === "eth_chainId") return `0x${chainId.toString(16)}`;
        if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") {
          if (switchError) throw switchError;
          return null;
        }
        return null;
      },
    };
    return { provider, seen };
  }

  it("asks for the chain as soon as it connects, not at the first signature", async () => {
    const { provider, seen } = wallet(1);
    await connectInjected(provider, { name: "MetaMask" }, CHAIN);
    // The offer is made during connect. Before, nothing asked until something was about to be signed.
    expect(seen).toContain("wallet_switchEthereumChain");
  });

  it("still returns a session when the wallet refuses the switch", async () => {
    // The whole point of the change: refusing used to throw out of connectInjected, so the person
    // was left signed out reading "the wallet is on chain 1" with nothing to act on.
    const { provider } = wallet(1, { code: 4001 });
    const session = await connectInjected(provider, { name: "MetaMask" }, CHAIN);
    expect(session.address).toBe(ACCOUNT);
    expect(session.kind).toBe("injected");
  });

  it("offers to ADD the chain when the wallet has never heard of it", async () => {
    // 4902 is "unrecognised chain": the wallet needs the metadata, not just a switch.
    const { provider, seen } = wallet(1, { code: 4902 });
    await connectInjected(provider, { name: "Rabby" }, CHAIN);
    expect(seen).toContain("wallet_addEthereumChain");
  });

  it("refuses to sign while the wallet is on another chain", async () => {
    // Connecting is permitted off-chain; signing is not. The guarded provider is what holds that
    // line, so a session on chain 1 cannot quietly send a transaction there.
    const { provider } = wallet(1, { code: 4001 });
    const session = await connectInjected(provider, { name: "MetaMask" }, CHAIN);
    await expect(session.provider!.request({ method: "eth_sendTransaction", params: [{}] })).rejects.toThrow(/Refusing to sign/);
  });
});

describe("address book and dashboard helpers", () => {
  it("keeps a contact's kind and note, and drops invalid kinds", () => {
    const data = sanitizeUserData({
      contacts: [
        { address: "0x1111111111111111111111111111111111111111", label: "Alice", kind: "person", note: "Treasurer" },
        { address: "0x2222222222222222222222222222222222222222", label: "Pool", kind: "robot" },
      ],
    });
    expect(data.contacts[0]).toMatchObject({ kind: "person", note: "Treasurer" });
    expect(data.contacts[1]!.kind).toBeUndefined();
  });

  it("mapLimited keeps order and never runs more than the limit at once", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapLimited([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5 * (8 - n)));
      running--;
      return n * 2;
    });
    expect(out).toEqual([2, 4, 6, 8, 10, 12, 14]);
    expect(peak).toBe(3);
  });
});

describe("prepared batches", () => {
  it("loads a step file for this vault and refuses one for another vault or with bad calls", () => {
    const file = JSON.stringify({ vault: A, title: "Move the assets\u202e", calls: [{ target: B, value: "5", data: "0x" }, { target: A, value: 0, data: "0xabcdef01" }] });
    const { title, drafts } = parseCallBatch(file, A.toLowerCase());
    expect(title).toBe("Move the assets");
    expect(drafts.map((d) => d.kind)).toEqual(["prebuilt", "prebuilt"]);
    expect(drafts[0]).toMatchObject({ call: { target: B, value: 5n, data: "0x" } });
    expect(parseCallBatch(JSON.stringify([{ target: B, value: "1", data: "0x" }]), A).drafts).toHaveLength(1);
    expect(() => parseCallBatch(file, B)).toThrow(/is for vault/);
    expect(() => parseCallBatch("not json", A)).toThrow(/JSON/);
    expect(() => parseCallBatch(JSON.stringify({ calls: [] }), A)).toThrow(/1 to 64/);
    expect(() => parseCallBatch(JSON.stringify([{ target: B, value: "-1", data: "0x" }]), A)).toThrow(/Call #1: value/);
    expect(() => parseCallBatch(JSON.stringify([{ target: B, value: "1", data: "0xabc" }]), A)).toThrow(/Call #1/);
  });
});

describe("litho1 addresses", () => {
  const evm = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
  const litho = "litho1wzvhjux9rqfdcwspp37srdgwp5tac7wgm9n203";

  it("stored data and imported files may hold litho1; 0x is what is kept", () => {
    const data = sanitizeUserData({ contacts: [{ address: litho, label: "Payroll" }, { address: evm, label: "Same account" }], vaults: [{ address: litho, name: "V", chainId: 9005 }] });
    expect(data.contacts).toEqual([{ address: evm, label: "Payroll" }]);
    expect(data.vaults[0]!.address).toBe(evm);
  });

  it("drafts and prepared batches take litho1", async () => {
    const registry = new Registry({} as never);
    const call = await buildCall({ id: "1", kind: "native", to: litho, amount: "1" }, { vault: A, registry });
    expect(call.target).toBe(evm);
    const batch = parseCallBatch(JSON.stringify({ vault: A, calls: [{ target: litho, value: "1", data: "0x" }] }), A);
    expect(batch.drafts[0]).toMatchObject({ call: { target: evm } });
    await expect(buildCall({ id: "2", kind: "native", to: "litho1notvalid", amount: "1" }, { vault: A, registry })).rejects.toThrow(/litho1... or 0x.../);
  });
});
