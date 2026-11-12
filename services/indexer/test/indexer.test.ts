import type { AddressInfo } from "node:net";
import { Contract, Wallet, parseEther, toBeHex } from "ethers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AITransactionGuardAbi,
  FreezeGuardClient,
  RecoveryGuardClient,
  SignerType,
  addSignature,
  adminCalls,
  assessmentFromReceipt,
  callBuilders,
  emptyBundle,
  freezeCalls,
  proposalIdFromReceipt,
  serializeBundle,
  signAssessment,
  type Call,
  type ProvenanceReceipt,
} from "@litho-vault/sdk";
import { account, addresses, createVault, increaseTime, keys, provider } from "../../../packages/sdk/test/helpers";
import { Indexer, Store, clientAddress, createApi, redactUrls, type SharedState } from "../src";

const alice = account(1);
const bob = account(2);
const carol = account(3);
const g1 = account(10);
const g2 = account(11);
const attester = account(9);

let store: Store;
let indexer: Indexer;
let startBlock: number;

beforeAll(async () => {
  startBlock = await provider.getBlockNumber();
  store = new Store();
  indexer = new Indexer({
    provider,
    store,
    factory: addresses.factory,
    aiGuard: addresses.aiGuard,
    recoveryGuard: addresses.recoveryGuard,
    freezeGuard: addresses.freezeGuard,
    startBlock: 0,
    confirmations: 0,
    batchSize: 500,
    failedTxWindow: 200,
  });
});

afterAll(() => store.close());

async function sync() {
  return indexer.syncOnce();
}

describe("emergency freeze events", () => {
  it("indexes freeze settings, votes, the freeze and lifting, and keeps the latest state as policy", async () => {
    const { vault } = await createVault(keys(1, 2, 3), 2, 1, parseEther("1"));
    const calls = freezeCalls(vault.address, addresses.freezeGuard);
    const run = async (call: ReturnType<typeof calls.lift>) => {
      const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([call])).wait());
      await (await vault.withSigner(bob).approve(id)).wait();
      await (await vault.withSigner(bob).execute(id)).wait();
    };
    await run(calls.configure({ enabled: true, threshold: 1, duration: 3600n, cooldown: 0n }));
    await (await new FreezeGuardClient(addresses.freezeGuard, provider).withSigner(carol).vote(vault.address)).wait();
    await sync();
    const names = store.all<{ name: string; source: string }>("SELECT name, source FROM events WHERE vault = ? AND source = 'freeze-guard' ORDER BY seq", vault.address);
    expect(names.map((n) => n.name)).toEqual(["FreezeConfigured", "FreezeVoted", "Frozen"]);
    const until = store.get<{ value: string }>("SELECT value FROM policy WHERE vault = ? AND key = 'frozenUntil'", vault.address)!;
    expect(Number(JSON.parse(until.value))).toBeGreaterThan(0);
    await run(calls.lift());
    await sync();
    expect(store.get<{ value: string }>("SELECT value FROM policy WHERE vault = ? AND key = 'frozenUntil'", vault.address)!.value).toBe('"0"');
  });
});

describe("indexing", () => {
  let vault: string;

  /** Everything the index derives for the vault, comparable between stores. */
  const DERIVED = { vaults: "address", signers: "vault", proposals: "vault", calls: "vault", approvals: "vault", policy: "vault", recovery_requests: "vault", ai_assessments: "vault", agent_activity: "vault" };
  const state = (s = store) => Object.fromEntries(Object.entries(DERIVED).map(([table, column]) => [table, s.all(`SELECT * FROM ${table} WHERE ${column} = ?`, vault).map((r) => JSON.stringify(r)).sort()]));
  /** A second index built from the chain in one go, without reorganizations or retries. */
  async function indexFromScratch() {
    const fresh = new Store();
    await new Indexer({ provider, store: fresh, factory: addresses.factory, aiGuard: addresses.aiGuard, recoveryGuard: addresses.recoveryGuard, startBlock: 0, confirmations: 0, batchSize: 500, failedTxWindow: 200 }).syncOnce();
    return fresh;
  }
  /** Proposes, approves with every key signer and executes. */
  async function executeWithAll(calls: readonly Call[]) {
    const { LithoVault } = await import("@litho-vault/sdk");
    const lv = new LithoVault(vault, { provider });
    const id = proposalIdFromReceipt(await (await lv.withSigner(alice).propose(calls)).wait());
    for (const s of [bob, carol]) await (await lv.withSigner(s).approve(id)).wait();
    await (await lv.withSigner(alice).execute(id)).wait();
  }

  it("discovers vaults from the factory and verifies their code", async () => {
    const created = await createVault([...keys(1, 2, 3), { address: g1.address, type: SignerType.RECOVERY }, { address: g2.address, type: SignerType.RECOVERY }], 2, 1, parseEther("5"));
    vault = created.vault.address;
    await sync();
    const row = store.get<{ threshold: number; code_ok: number; creator: string }>("SELECT threshold, code_ok, creator FROM vaults WHERE address = ?", vault);
    expect(row).toMatchObject({ threshold: 2, code_ok: 1 });
    expect(store.all("SELECT signer FROM signers WHERE vault = ?", vault)).toHaveLength(5);
    expect(startBlock).toBeGreaterThan(0);
  });

  it("indexes proposals, calls, approvals, execution and cancellations", async () => {
    const v = (await import("@litho-vault/sdk")).LithoVault;
    const lv = new v(vault, { provider });
    const to = Wallet.createRandom().address;
    const p1 = proposalIdFromReceipt(await (await lv.withSigner(alice).propose([callBuilders.native(to, 1n), callBuilders.raw(addresses.recorder, "0x1234")])).wait());
    await (await lv.withSigner(bob).approve(p1)).wait();
    await (await lv.withSigner(bob).revoke(p1)).wait();
    await (await lv.withSigner(carol).approve(p1)).wait();
    const p2 = proposalIdFromReceipt(await (await lv.withSigner(alice).propose([callBuilders.native(to, 2n)])).wait());
    await (await lv.withSigner(alice).cancel(p2)).wait();
    const p3 = proposalIdFromReceipt(await (await lv.withSigner(alice).propose([callBuilders.native(to, 3n)])).wait());
    await (await lv.withSigner(bob).approve(p3)).wait();
    await (await lv.withSigner(bob).execute(p3)).wait();
    await sync();

    const proposals = store.all<{ id: number; status: string; executed_by: string | null }>("SELECT id, status, executed_by FROM proposals WHERE vault = ? ORDER BY id", vault);
    expect(proposals.map((p) => [p.id, p.status])).toEqual([
      [1, "pending"],
      [2, "cancelled"],
      [3, "executed"],
    ]);
    expect(proposals[2]!.executed_by).toBe(bob.address);
    expect(store.all("SELECT idx, target, value FROM calls WHERE vault = ? AND proposal_id = 1", vault)).toEqual([
      { idx: 0, target: to, value: "1" },
      { idx: 1, target: addresses.recorder, value: "0" },
    ]);
    const approvals = store.all<{ signer: string; approved: number }>("SELECT signer, approved FROM approvals WHERE vault = ? AND proposal_id = 1 ORDER BY signer", vault);
    expect(Object.fromEntries(approvals.map((a) => [a.signer, a.approved]))).toEqual({ [alice.address]: 1, [bob.address]: 0, [carol.address]: 1 });
    expect(store.get<{ proposal_count: number }>("SELECT proposal_count FROM vaults WHERE address = ?", vault)?.proposal_count).toBe(3);
  });

  it("indexes configuration changes, policies, AI assessments, agents and recovery", async () => {
    const { LithoVault } = await import("@litho-vault/sdk");
    const lv = new LithoVault(vault, { provider });
    const admin = adminCalls(vault);
    const govern = async (calls: Parameters<typeof lv.propose>[0]) => {
      const id = proposalIdFromReceipt(await (await lv.withSigner(alice).propose(calls)).wait());
      await (await lv.withSigner(bob).approve(id)).wait();
      await (await lv.withSigner(alice).execute(id)).wait();
      return id;
    };
    await govern([
      admin.setAssetLimit("0x0000000000000000000000000000000000000000", parseEther("1"), parseEther("2")),
      admin.setTargetDenied(addresses.recorder, true),
      admin.setAIConfig({ mode: 1, failMode: 0, attester: attester.address, maxRiskScore: 10000, moderateRisk: 10000, highRisk: 10000, moderateThreshold: 0, highThreshold: 0 }),
      admin.configureRecovery({ enabled: true, threshold: 2, delay: 86_400n, window: 86_400n }),
    ]);
    await govern([admin.changeThreshold(3)]);
    const id = proposalIdFromReceipt(await (await lv.withSigner(alice).propose([callBuilders.native(alice.address, 1n)])).wait());
    const p = await lv.proposal(id);
    const now = BigInt((await provider.getBlock("latest"))!.timestamp);
    const receipt: ProvenanceReceipt = {
      kind: "litho-vault-ai-receipt",
      version: 1,
      chainId: "31337",
      account: vault,
      proposalId: id.toString(),
      callsHash: p.callsHash,
      configEpoch: p.configEpoch.toString(),
      model: { provider: "test", name: "m", version: "1" },
      inputHash: toBeHex(1, 32),
      outputHash: toBeHex(2, 32),
      riskScore: 8100,
      recommendation: 2,
      reasons: ["x"],
      issuedAt: now.toString(),
      expiresAt: (now + 3600n).toString(),
      attester: attester.address,
    };
    const assessment = assessmentFromReceipt(receipt);
    const sig = await signAssessment(attester, 31337n, addresses.aiGuard, vault, id, p.callsHash, p.configEpoch, assessment);
    await (await new Contract(addresses.aiGuard, AITransactionGuardAbi as never, bob).getFunction("recordAssessment")(vault, id, assessment, sig)).wait();
    const guard = new RecoveryGuardClient(addresses.recoveryGuard, provider);
    const r = RecoveryGuardClient.requestIdFromLogs((await (await guard.withSigner(g1).propose(vault, bob.address, Wallet.createRandom().address)).wait())!.logs);
    await (await guard.withSigner(g2).approve(vault, r)).wait();
    await sync();

    const policy = Object.fromEntries(store.all<{ key: string; value: string }>("SELECT key, value FROM policy WHERE vault = ?", vault).map((x) => [x.key, JSON.parse(x.value)]));
    expect(policy["assetLimit:0x0000000000000000000000000000000000000000"]).toEqual({ maxPerTx: parseEther("1").toString(), maxPerDay: parseEther("2").toString() });
    expect(policy[`denied:${addresses.recorder}`]).toBe(true);
    expect(policy.ai.attester).toBe(attester.address);
    expect(policy.recovery.enabled).toBe(true);
    expect(store.get<{ threshold: number; config_epoch: number }>("SELECT threshold, config_epoch FROM vaults WHERE address = ?", vault)).toMatchObject({ threshold: 3, config_epoch: 6 });
    expect(store.get<{ status: string }>("SELECT status FROM proposals WHERE vault = ? AND id = 1", vault)?.status).toBe("stale");
    expect(store.get<{ risk: number; receipt_hash: string }>("SELECT risk, receipt_hash FROM ai_assessments WHERE vault = ?", vault)).toMatchObject({ risk: 8100, receipt_hash: assessment.receiptHash });
    expect(store.get<{ approvals: number; status: string }>("SELECT approvals, status FROM recovery_requests WHERE vault = ?", vault)).toMatchObject({ approvals: 2, status: "pending" });
    (globalThis as Record<string, unknown>).__receipt = receipt;
  });

  it("records reverted transactions sent to vaults as failed executions", async () => {
    const { LithoVault } = await import("@litho-vault/sdk");
    const lv = new LithoVault(vault, { provider });
    const id = proposalIdFromReceipt(await (await lv.withSigner(alice).propose([callBuilders.native(alice.address, 1n)])).wait());
    // Force the failing transaction on-chain (skip gas estimation) so it is mined with status 0.
    const data = (await import("@litho-vault/sdk")).accountInterface.encodeFunctionData("execute", [id]);
    // Hardhat mines a reverting transaction and reports the revert with the transaction hash.
    let hash: string;
    try {
      hash = (await alice.sendTransaction({ to: vault, data, gasLimit: 500_000 })).hash;
    } catch (e) {
      hash = (e as { error?: { data?: { txHash?: string } } }).error!.data!.txHash!;
    }
    expect((await provider.getTransactionReceipt(hash))?.status).toBe(0);
    await sync();
    const failed = store.get<{ method: string; proposal_id: number; sender: string }>("SELECT method, proposal_id, sender FROM failed_executions WHERE tx = ?", hash);
    expect(failed).toEqual({ method: "execute", proposal_id: Number(id), sender: alice.address });
    expect(store.get("SELECT name FROM events WHERE tx = ?", hash)).toEqual({ name: "TransactionFailed" });
  });

  it("rolls back and re-indexes after a reorganization", async () => {
    const before = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM events")!.n;
    const [last, previous] = store.all<{ number: number }>("SELECT number FROM blocks ORDER BY number DESC LIMIT 2").map((b) => b.number);
    store.run("UPDATE blocks SET hash = ? WHERE number = ?", toBeHex(1, 32), last!);
    const r = await sync();
    // Hashes are stored per indexed range: the fork can be anywhere after the previous one.
    expect(r.reorgAt).toBe(previous! + 1);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM events")!.n).toBe(before);
  });

  it("rolls back from the newest matching stored block and rebuilds state updated in place", async () => {
    const { LithoVault } = await import("@litho-vault/sdk");
    const lv = new LithoVault(vault, { provider });
    const id = proposalIdFromReceipt(await (await lv.withSigner(alice).propose([callBuilders.native(alice.address, 1n)])).wait());
    await (await lv.withSigner(bob).approve(id)).wait();
    await sync();
    const matching = indexer.lastBlock;
    await provider.send("evm_mine", []);
    await provider.send("evm_mine", []);
    await sync();
    const tip = indexer.lastBlock;
    expect(store.all("SELECT number FROM blocks WHERE number > ?", matching)).toEqual([{ number: tip }]);
    // The blocks after `matching` are replaced. The index still holds what the orphaned fork did in
    // a block before the next stored hash: bob revoked, a guardian approved the recovery request
    // and the configuration changed, all applied to rows that existed before the fork.
    const at = matching + 1;
    const orphan = toBeHex(7, 32);
    const orphanEvent = (name: string, args: Record<string, unknown>, logIndex: number) =>
      store.run("INSERT INTO events(vault, source, name, args, proposal_id, block, log_index, tx, timestamp) VALUES(?,?,?,?,?,?,?,?,?)", vault, "vault", name, JSON.stringify(args), null, at, logIndex, orphan, 0);
    orphanEvent("ApprovalRevoked", { proposalId: String(id), signer: bob.address }, 0);
    store.run("UPDATE approvals SET approved = 0, block = ?, tx = ? WHERE vault = ? AND proposal_id = ? AND signer = ?", at, orphan, vault, Number(id), bob.address);
    orphanEvent("RecoveryApproved", { account: vault, requestId: "1", guardian: g1.address }, 1);
    store.run("UPDATE recovery_requests SET approvals = approvals + 1 WHERE vault = ?", vault);
    orphanEvent("ConfigurationChanged", { previousEpoch: "6", newEpoch: "7" }, 2);
    store.run("UPDATE vaults SET config_epoch = config_epoch + 1, updated_block = ? WHERE address = ?", at, vault);
    store.run("UPDATE proposals SET status = 'stale' WHERE vault = ? AND status = 'pending'", vault);
    store.run("UPDATE blocks SET hash = ? WHERE number = ?", orphan, tip);

    const r = await sync();
    expect(r.reorgAt).toBe(at);
    expect(store.get("SELECT 1 FROM events WHERE tx = ?", orphan)).toBeUndefined();
    expect(store.get<{ approved: number }>("SELECT approved FROM approvals WHERE vault = ? AND proposal_id = ? AND signer = ?", vault, Number(id), bob.address)?.approved).toBe(1);
    const fresh = await indexFromScratch();
    expect(state()).toEqual(state(fresh));
    fresh.close();
  });

  it("reconciles drift against contract state", async () => {
    store.run("UPDATE vaults SET threshold = 1 WHERE address = ?", vault);
    store.run("DELETE FROM signers WHERE vault = ? AND signer = ?", vault, carol.address);
    const diffs = await indexer.reconcile(vault);
    expect(diffs).toEqual(expect.arrayContaining(["threshold 1 → 3", "signer set differs"]));
    expect(await indexer.reconcile(vault)).toEqual([]);
    expect(store.all("SELECT signer FROM signers WHERE vault = ?", vault)).toHaveLength(5);
  });

  it("reconciles an undercounted proposalCount by backfilling the missing proposal and call rows, not just the number", async () => {
    const { LithoVault } = await import("@litho-vault/sdk");
    const lv = new LithoVault(vault, { provider });
    const id = proposalIdFromReceipt(await (await lv.withSigner(alice).propose([callBuilders.native(alice.address, 1n)])).wait());
    await sync();
    expect(store.get("SELECT 1 FROM proposals WHERE vault = ? AND id = ?", vault, Number(id))).toBeTruthy();
    // Simulate a gap in the original ingest: the ProposalCreated event, and the proposal/call rows
    // derived from it, never made it in (so the counter never reached this proposal either).
    const before = store.get<{ proposal_count: number }>("SELECT proposal_count FROM vaults WHERE address = ?", vault)!.proposal_count;
    store.run("DELETE FROM calls WHERE vault = ? AND proposal_id = ?", vault, Number(id));
    store.run("DELETE FROM proposals WHERE vault = ? AND id = ?", vault, Number(id));
    store.run("DELETE FROM events WHERE vault = ? AND name = 'ProposalCreated' AND proposal_id = ?", vault, Number(id));
    store.run("UPDATE vaults SET proposal_count = ? WHERE address = ?", before - 1, vault);

    const diffs = await indexer.reconcile(vault);
    expect(diffs).toEqual(expect.arrayContaining([`proposalCount ${before - 1} → ${before}`]));
    expect(store.get<{ proposal_count: number }>("SELECT proposal_count FROM vaults WHERE address = ?", vault)!.proposal_count).toBe(before);
    expect(store.get("SELECT 1 FROM proposals WHERE vault = ? AND id = ?", vault, Number(id))).toBeTruthy();
    expect(store.all("SELECT 1 FROM calls WHERE vault = ? AND proposal_id = ?", vault, Number(id))).toHaveLength(1);
    expect(await indexer.reconcile(vault)).toEqual([]);
  });

  describe("API", () => {
    let base: string;
    let server: ReturnType<typeof createApi>;
    beforeAll(async () => {
      server = createApi({ store, provider, chainId: 31337n, rateLimit: 1000 });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));
    const get = async (path: string) => {
      const res = await fetch(`${base}${path}`);
      return { status: res.status, body: (await res.json()) as Record<string, unknown>, headers: res.headers };
    };

    it("serves vaults, history, proposals, recovery, agents and signer lookups", async () => {
      const v = await get(`/v1/vaults/${vault}`);
      expect(v.status).toBe(200);
      expect((v.body.vault as { threshold: number }).threshold).toBe(3);
      expect(v.headers.get("x-content-type-options")).toBe("nosniff");
      const events = await get(`/v1/vaults/${vault}/events?limit=500`);
      const names = (events.body.events as { name: string }[]).map((e) => e.name);
      expect(names).toEqual(expect.arrayContaining(["AccountCreated", "ProposalCreated", "ProposalExecuted", "AIAssessmentRecorded", "RecoveryProposed", "TransactionFailed"]));
      expect((await get(`/v1/vaults/${vault}/proposals?status=executed`)).body.proposals).toHaveLength(3);
      const p = await get(`/v1/vaults/${vault}/proposals/1`);
      expect((p.body.calls as unknown[]).length).toBe(2);
      expect((await get(`/v1/vaults/${vault}/recovery`)).body.requests).toHaveLength(1);
      expect((await get(`/v1/signers/${bob.address}/vaults`)).body.vaults).toEqual(expect.arrayContaining([expect.objectContaining({ address: vault, signerType: 1 })]));
    });

    it("validates input and never leaks internals", async () => {
      expect((await get("/v1/vaults/0x123")).status).toBe(400);
      expect((await get(`/v1/vaults/${Wallet.createRandom().address}`)).status).toBe(404);
      expect((await get(`/v1/vaults/${vault}/events?limit=abc`)).status).toBe(400);
      expect((await get(`/v1/vaults/${vault}/proposals?status=' OR 1=1 --`)).status).toBe(400);
      expect((await get("/nope")).status).toBe(404);
      const res = await fetch(`${base}/v1/signatures`, { method: "POST", headers: { "content-type": "text/plain" }, body: "x" });
      expect(res.status).toBe(415);
      const big = await fetch(`${base}/v1/signatures`, { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(70_000) });
      expect(big.status).toBe(413);
    });

    it("relays only valid off-chain approvals for the current proposal", async () => {
      const { LithoVault } = await import("@litho-vault/sdk");
      const lv = new LithoVault(vault, { provider });
      const id = proposalIdFromReceipt(await (await lv.withSigner(alice).propose([callBuilders.native(alice.address, 1n)])).wait());
      const d = await lv.proposalDetails(id);
      const identity = { chainId: 31337n, vault, proposalId: id, configEpoch: d.proposal.configEpoch, digest: d.digest };
      let bundle = addSignature(emptyBundle(identity), await lv.withSigner(bob).signApproval(id));
      bundle = addSignature(bundle, { signer: carol.address, signature: (await lv.withSigner(bob).signApproval(id)).signature });
      const post = await fetch(`${base}/v1/signatures`, { method: "POST", headers: { "content-type": "application/json" }, body: serializeBundle(bundle) });
      const result = (await post.json()) as { accepted: string[]; rejected: { signer: string }[] };
      expect(post.status).toBe(200);
      expect(result.accepted).toEqual([bob.address]);
      expect(result.rejected.map((r) => r.signer)).toEqual([carol.address]);
      const stored = await get(`/v1/vaults/${vault}/proposals/${id}/signatures`);
      expect((stored.body.signatures as { signer: string }[]).map((s) => s.signer)).toEqual([bob.address]);
      const wrongChain = await fetch(`${base}/v1/signatures`, { method: "POST", headers: { "content-type": "application/json" }, body: serializeBundle({ ...bundle, chainId: "1" }) });
      expect(wrongChain.status).toBe(400);
    });

    it("stores provenance receipts only when an on-chain assessment commits to them", async () => {
      const receipt = (globalThis as Record<string, unknown>).__receipt as ProvenanceReceipt;
      const post = (r: unknown) => fetch(`${base}/v1/ai/receipts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(r) });
      const ok = await post(receipt);
      expect(ok.status).toBe(200);
      const { receiptHash: hash } = (await ok.json()) as { receiptHash: string };
      expect((await get(`/v1/ai/receipts/${hash}`)).body).toEqual(receipt);
      expect((await post({ ...receipt, riskScore: 1 })).status).toBe(404);
      expect((await post({ hello: "world" })).status).toBe(400);
    });

    it("answers browsers only from the configured origins (Thanos Wallet's website and desktop app)", async () => {
      const api = createApi({ store, provider, chainId: 31337n, rateLimit: 1000, corsOrigins: ["https://thanos.fi", "null"] });
      await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
      const url = `http://127.0.0.1:${(api.address() as AddressInfo).port}/health`;
      const allowed = async (origin: string) => (await fetch(url, { headers: { origin } })).headers.get("access-control-allow-origin");
      try {
        expect(await allowed("https://thanos.fi")).toBe("https://thanos.fi");
        // The desktop app's pages are file:// (an opaque origin), so it sends "Origin: null".
        expect(await allowed("null")).toBe("null");
        expect(await allowed("https://evil.example")).toBeNull();
        const preflight = await fetch(url, { method: "OPTIONS", headers: { origin: "https://thanos.fi", "access-control-request-method": "POST" } });
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get("access-control-allow-origin")).toBe("https://thanos.fi");
        expect(preflight.headers.get("access-control-allow-methods")).toBe("GET, POST");
      } finally {
        await new Promise<void>((r) => api.close(() => r()));
      }
    });

    it("rate-limits clients", async () => {
      const limited = createApi({ store, provider, chainId: 31337n, rateLimit: 3 });
      await new Promise<void>((r) => limited.listen(0, "127.0.0.1", r));
      const url = `http://127.0.0.1:${(limited.address() as AddressInfo).port}/health`;
      const codes = [];
      for (let i = 0; i < 5; i++) codes.push((await fetch(url)).status);
      await new Promise<void>((r) => limited.close(() => r()));
      expect(codes).toEqual([200, 200, 200, 429, 429]);
    });

    it("still bounds request rates with a local fallback when the shared rate-limit store is down", async () => {
      const broken: SharedState = {
        kind: "memory",
        take: () => Promise.reject(new Error("store unavailable")),
        get: () => Promise.resolve(null),
        set: () => Promise.resolve(),
        lock: () => Promise.resolve(true),
        ping: () => Promise.resolve(false),
        close: () => Promise.resolve(),
      };
      const limited = createApi({ store, provider, chainId: 31337n, rateLimit: 3, shared: broken });
      await new Promise<void>((r) => limited.listen(0, "127.0.0.1", r));
      const url = `http://127.0.0.1:${(limited.address() as AddressInfo).port}/health`;
      const codes = [];
      for (let i = 0; i < 5; i++) codes.push((await fetch(url)).status);
      await new Promise<void>((r) => limited.close(() => r()));
      // Every call hits the broken store first (always rejects) and falls back to the local
      // limiter, which has the same 3-per-minute capacity — not the unconditional "allow" the
      // fallback used to be.
      expect(codes).toEqual([200, 200, 200, 429, 429]);
    });
  });

  it("keeps up with new blocks incrementally", async () => {
    await increaseTime(10);
    const r = await sync();
    expect(r.from).toBeGreaterThan(0);
  });

  it("reading a range again (a retry after an RPC error) does not apply its events twice", async () => {
    // An agent signer and its target, so the range also has agent activity (rows with no unique key),
    // and an initial signer replaced (reading the creation again must not bring it back).
    const agent = Wallet.createRandom().address;
    const admin = adminCalls(vault);
    await executeWithAll([admin.addSigner(agent, SignerType.AGENT, 3), admin.setAgentTarget(agent, addresses.recorder, true), admin.replaceSigner(g2.address, Wallet.createRandom().address)]);
    await sync();
    const before = state();
    expect(before.agent_activity).toHaveLength(1);
    expect(store.get<{ approvals: number }>("SELECT approvals FROM recovery_requests WHERE vault = ?", vault)?.approvals).toBeGreaterThan(0);
    // A pass that failed part-way stored some of its events but not the cursor: the next pass reads
    // the same blocks again.
    await indexer.indexRange(startBlock, indexer.lastBlock, await provider.getBlockNumber());
    expect(state()).toEqual(before);
  });

  it("reconciles against the indexed block, not the chain head", async () => {
    await sync();
    // Executed on-chain but not indexed yet (the index lags the head by `confirmations` blocks).
    await executeWithAll([adminCalls(vault).changeThreshold(2)]);
    expect(await indexer.reconcile(vault)).toEqual([]);
    await sync();
    expect(await indexer.reconcile(vault)).toEqual([]);
    expect(store.get<{ threshold: number }>("SELECT threshold FROM vaults WHERE address = ?", vault)?.threshold).toBe(2);
  });
});

describe("events pagination", () => {
  it("pages in the order it lists, without gaps or repeats", async () => {
    const s = new Store();
    const v = Wallet.createRandom().address;
    s.run("INSERT INTO vaults(address, creator, salt, created_block, created_tx, threshold, min_human, updated_block) VALUES(?,?,?,?,?,?,?,?)", v, v, "0x00", 10, toBeHex(10, 32), 1, 1, 10);
    const add = (block: number, logIndex: number, name: string) =>
      s.run("INSERT INTO events(vault, source, name, args, proposal_id, block, log_index, tx, timestamp) VALUES(?,?,?,?,?,?,?,?,?)", v, "vault", name, "{}", null, block, logIndex, toBeHex(block, 32), 0);
    // A range's logs are stored first; reverted transactions found in it follow (higher seq),
    // with negative log indexes.
    add(10, 0, "A");
    add(11, 0, "B");
    add(11, 1, "C");
    add(12, 0, "D");
    add(10, -1, "Failed10");
    add(11, -2, "Failed11");
    const server = createApi({ store: s, provider, chainId: 31337n, rateLimit: 1000 });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/vaults/${v}/events`;
    type Page = { events: { name: string; cursor: number }[] };
    try {
      const all = ((await (await fetch(`${base}?limit=500`)).json()) as Page).events.map((e) => e.name);
      expect(all).toEqual(["D", "C", "B", "Failed11", "A", "Failed10"]);
      const paged: string[] = [];
      let cursor: number | undefined;
      for (;;) {
        const page = ((await (await fetch(`${base}?limit=2${cursor === undefined ? "" : `&before=${cursor}`}`)).json()) as Page).events;
        if (!page.length) break;
        paged.push(...page.map((e) => e.name));
        cursor = page.at(-1)!.cursor;
      }
      expect(paged).toEqual(all);
      // A cursor whose event was removed (reorganization) is refused rather than silently skipping.
      expect((await fetch(`${base}?before=999`)).status).toBe(410);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      s.close();
    }
  });
});

describe("log redaction", () => {
  it("keeps only scheme and host of URLs in error text (RPC URLs carry API keys)", () => {
    const message = 'server response 401 (info={ "requestUrl": "https://mainnet.example.io/v3/0123abcd?key=s3cret", "other": "wss://user:pw@node.example.io:8546/ws" })';
    const out = redactUrls(message);
    expect(out).not.toMatch(/0123abcd|s3cret|user|pw@/);
    expect(out).toContain('"requestUrl": "https://mainnet.example.io/[redacted]"');
    expect(out).toContain("wss://node.example.io:8546/[redacted]");
    expect(redactUrls("connect ECONNREFUSED http://127.0.0.1:8545")).toBe("connect ECONNREFUSED http://127.0.0.1:8545");
  });
});

describe("client address for rate limiting", () => {
  const req = (xff: string | undefined, remote = "10.0.0.1") => ({ headers: xff === undefined ? {} : { "x-forwarded-for": xff }, socket: { remoteAddress: remote } }) as never;

  it("ignores X-Forwarded-For unless proxies are trusted (clients cannot spoof it)", () => {
    expect(clientAddress(req("1.2.3.4"), 0)).toBe("10.0.0.1");
  });

  it("takes the hop appended by the trusted proxy, not a client-supplied one", () => {
    // The client sent "6.6.6.6"; the proxy appended the real address 1.2.3.4.
    expect(clientAddress(req("6.6.6.6, 1.2.3.4"), 1)).toBe("1.2.3.4");
    expect(clientAddress(req("6.6.6.6, 1.2.3.4, 172.16.0.2"), 2)).toBe("1.2.3.4");
    expect(clientAddress(req(undefined), 1)).toBe("10.0.0.1");
  });
});
