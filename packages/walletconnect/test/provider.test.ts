import { describe, expect, it } from "vitest";
import { LITHOSPHERE_MAINNET } from "@litho-vault/sdk";
import { WalletConnectProvider, restoreSession, sessionAccount, startPairing, type SessionLike, type SignClientLike } from "../src";

const ACCOUNT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

function session(overrides: Partial<SessionLike> = {}, accounts = [`eip155:9005:${ACCOUNT}`], methods = ["eth_sendTransaction", "eth_signTypedData_v4"]): SessionLike {
  return {
    topic: "topic-1",
    expiry: Math.floor(Date.now() / 1000) + 3600,
    namespaces: { eip155: { accounts, methods, events: ["chainChanged", "accountsChanged"] } },
    peer: { metadata: { name: "Thanos Wallet", url: "https://thanos.fi", icons: ["https://thanos.fi/icon.png"] } },
    ...overrides,
  };
}

function fakeClient(sessions: SessionLike[] = []) {
  const handlers = new Map<string, ((...a: any[]) => void)[]>();
  const requests: { chainId: string; method: string; params: unknown }[] = [];
  const client: SignClientLike = {
    async connect() {
      return { uri: "wc:abc@2?relay-protocol=irn&symKey=xyz", approval: async () => session() };
    },
    async request({ chainId, request }) {
      requests.push({ chainId, method: request.method, params: request.params });
      return "0xresult" as never;
    },
    async disconnect() {},
    on(event, listener) {
      handlers.set(event, [...(handlers.get(event) ?? []), listener]);
    },
    session: { getAll: () => sessions },
  };
  const fire = (event: string, payload: unknown) => handlers.get(event)?.forEach((h) => h(payload));
  return { client, requests, fire };
}

const typed = (chainId: number) => JSON.stringify({ domain: { chainId }, types: {}, primaryType: "Approval", message: {} });

describe("WalletConnect chain checks", () => {
  it("requires an approved account on the configured chain and the needed methods", () => {
    expect(sessionAccount(session(), LITHOSPHERE_MAINNET)).toBe(ACCOUNT);
    expect(() => sessionAccount(session({}, [`eip155:1:${ACCOUNT}`]), LITHOSPHERE_MAINNET)).toThrow(/did not approve Lithosphere Mainnet/);
    expect(() => sessionAccount(session({}, undefined, ["eth_sendTransaction"]), LITHOSPHERE_MAINNET)).toThrow(/eth_signTypedData_v4/);
    expect(() => sessionAccount(session({}, ["eip155:9005:0xnothex"]), LITHOSPHERE_MAINNET)).toThrow(/invalid account/);
  });

  it("sends signing requests for the configured chain only", async () => {
    const { client, requests } = fakeClient();
    const provider = new WalletConnectProvider(client, session(), LITHOSPHERE_MAINNET, async () => "0xrpc");
    await provider.request({ method: "eth_signTypedData_v4", params: [ACCOUNT, typed(9005)] });
    await provider.request({ method: "eth_sendTransaction", params: [{ from: ACCOUNT, to: ACCOUNT, chainId: "0x232d" }] });
    expect(requests.map((r) => r.chainId)).toEqual(["eip155:9005", "eip155:9005"]);
    await expect(provider.request({ method: "eth_signTypedData_v4", params: [ACCOUNT, typed(1)] })).rejects.toThrow(/another chain/);
    await expect(provider.request({ method: "eth_sendTransaction", params: [{ from: ACCOUNT, chainId: 1 }] })).rejects.toThrow(/another chain/);
    await expect(provider.request({ method: "eth_sendTransaction", params: [{ from: "0x0000000000000000000000000000000000000001" }] })).rejects.toThrow(/not from the connected account/);
    await expect(provider.request({ method: "personal_sign", params: [] })).rejects.toThrow(/not supported/);
    expect(await provider.request({ method: "eth_blockNumber" })).toBe("0xrpc");
  });

  it("tells the page each time the wallet has something to approve, and not for reads or refused requests", async () => {
    const { client } = fakeClient();
    const provider = new WalletConnectProvider(client, session(), LITHOSPHERE_MAINNET, async () => "0xrpc");
    let asked = 0;
    provider.onWalletRequest = () => asked++;
    await provider.request({ method: "eth_signTypedData_v4", params: [ACCOUNT, typed(9005)] });
    await provider.request({ method: "eth_sendTransaction", params: [{ from: ACCOUNT, to: ACCOUNT }] });
    await provider.request({ method: "eth_blockNumber" });
    await expect(provider.request({ method: "eth_sendTransaction", params: [{ from: ACCOUNT, chainId: 1 }] })).rejects.toThrow(/another chain/);
    expect(asked).toBe(2);
  });

  it("reports the wallet's real chain and refuses to sign after it switches away", async () => {
    const { client, fire } = fakeClient();
    const provider = new WalletConnectProvider(client, session(), LITHOSPHERE_MAINNET, async () => null);
    fire("session_event", { topic: "topic-1", params: { event: { name: "chainChanged", data: 1 } } });
    expect(await provider.request({ method: "eth_chainId" })).toBe("0x1");
    await expect(provider.request({ method: "eth_signTypedData_v4", params: [ACCOUNT, typed(9005)] })).rejects.toThrow(/switched to chain 1/);
    fire("session_event", { topic: "other-topic", params: { event: { name: "chainChanged", data: 9005 } } });
    expect(await provider.request({ method: "eth_chainId" })).toBe("0x1");
    fire("session_event", { topic: "topic-1", params: { event: { name: "chainChanged", data: "0x232d" } } });
    expect(await provider.request({ method: "eth_chainId" })).toBe("0x232d");
  });

  it("stops after the session is deleted or expires", async () => {
    const { client, fire } = fakeClient();
    const provider = new WalletConnectProvider(client, session(), LITHOSPHERE_MAINNET, async () => null);
    fire("session_delete", { topic: "topic-1" });
    await expect(provider.request({ method: "eth_signTypedData_v4", params: [ACCOUNT, typed(9005)] })).rejects.toThrow(/closed/);
    expect(await provider.request({ method: "eth_accounts" })).toEqual([]);
    const expired = new WalletConnectProvider(client, session({ expiry: 1 }), LITHOSPHERE_MAINNET, async () => null);
    await expect(expired.request({ method: "eth_signTypedData_v4", params: [ACCOUNT, typed(9005)] })).rejects.toThrow(/expired/);
  });

  it("pairs and restores only sessions approved for the chain", async () => {
    const { client } = fakeClient([session({ topic: "old", expiry: 1 }), session({ topic: "eth" }, [`eip155:1:${ACCOUNT}`]), session({ topic: "good" })]);
    expect(restoreSession(client, LITHOSPHERE_MAINNET)?.topic).toBe("good");
    const pairing = await startPairing(client, LITHOSPHERE_MAINNET);
    expect(pairing.uri.startsWith("wc:")).toBe(true);
    expect((await pairing.approved()).account).toBe(ACCOUNT);
  });
});
