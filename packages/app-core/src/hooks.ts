import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Contract, getAddress, isAddress, type ContractTransactionResponse, type Signer } from "ethers";
import {
  LithoVault,
  RecoveryGuardClient,
  SignerType,
  NOT_AUTHORIZED,
  describeError,
  shortAccount,
  parseAddress,
  reviewDraft,
  reviewProposal,
  ERC20_ABI,
  lithicBalanceOf,
  lithicTransferBlockers,
  vaultHistoryPage,
  HISTORY_BUDGET,
  type Call,
  type HistoryPage,
  type ProposalDetails,
  type RecoveryRequest,
  type TokenInfo,
  type TransactionReview,
  type VaultEvent,
  type VaultSnapshot,
} from "@litho-vault/sdk";
import { useApp } from "./context";
import { getDisplayCurrency, subscribeFx, type DisplayCurrency } from "./fx";
import { AccountMismatchError, signerFor, type WalletSession } from "./session";

export interface AsyncState<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  reload(): void;
}

/**
 * Runs an async loader, re-running when `deps` change, when the app refreshes after a
 * transaction, and every `pollMs` if given. Stale results from older runs are discarded.
 */
export function useAsync<T>(loader: () => Promise<T>, deps: unknown[], pollMs?: number): AsyncState<T> {
  const { refreshKey } = useApp();
  const [state, setState] = useState<{ data: T | undefined; error: string | null; loading: boolean }>({ data: undefined, error: null, loading: true });
  const [tick, setTick] = useState(0);
  const run = useRef(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    const id = ++run.current;
    setState((s) => ({ ...s, loading: true }));
    loader().then(
      (data) => {
        if (id === run.current) setState({ data, error: null, loading: false });
      },
      (error) => {
        if (id === run.current) setState((s) => ({ data: s.data, error: describeError(error), loading: false }));
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, refreshKey, tick]);

  // Polling stops while the tab is hidden and resumes with an immediate read when it comes back.
  // A vault left open in a background tab was re-reading the chain every 15 seconds for nobody,
  // which costs the user's RPC endpoint and, on a laptop, their battery. Coming back visible
  // refreshes at once rather than waiting out the rest of an interval, so the screen is never
  // staler than the moment it is looked at.
  useEffect(() => {
    if (!pollMs) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    // `typeof document`, never a bare `document?.`: optional chaining guards a
    // null VALUE, not an undeclared BINDING. React Native declares no `document`
    // at all, so evaluating the identifier throws ReferenceError before `?.` is
    // ever reached — which is what crashed the Android app on first render, from
    // inside this effect. Resolved once here so there is one guarded reference.
    const doc: Document | undefined = typeof document === "undefined" ? undefined : document;
    const hidden = () => doc?.visibilityState === "hidden";
    const start = () => {
      if (timer === undefined && !hidden()) timer = setInterval(reload, pollMs);
    };
    const stop = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    const onVisibility = () => {
      if (hidden()) stop();
      else {
        reload();
        start();
      }
    };
    start();
    doc?.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      doc?.removeEventListener("visibilitychange", onVisibility);
    };
  }, [pollMs, reload]);

  return { ...state, reload };
}

/** The vault at `address`, or null for a missing or malformed address (e.g. from a hand-edited link). */
export function useVault(address: string | undefined): LithoVault | null {
  const { readProvider } = useApp();
  return useMemo(() => (address && parseAddress(address) ? new LithoVault(address, { provider: readProvider }) : null), [address, readProvider]);
}

export function useSnapshot(address: string | undefined, pollMs = 15_000) {
  const vault = useVault(address);
  return useAsync<VaultSnapshot | null>(async () => (vault ? vault.snapshot() : null), [vault], pollMs);
}

export type Role = "signer" | "agent" | "guardian" | "watcher";

/** The connected account's role in a vault. */
export function roleOf(snapshot: VaultSnapshot | null | undefined, account: string | null | undefined): Role {
  const s = snapshot?.signers.find((x) => x.address.toLowerCase() === account?.toLowerCase());
  if (!s) return "watcher";
  if (s.type === SignerType.AGENT) return "agent";
  if (s.type === SignerType.RECOVERY) return "guardian";
  return "signer";
}

export function useProposalList(address: string | undefined, page: number, pageSize = 10) {
  const vault = useVault(address);
  return useAsync<ProposalDetails[]>(async () => (vault ? vault.listProposals({ offset: page * pageSize, limit: pageSize }) : []), [vault, page, pageSize], 20_000);
}

/** Every proposal still open for approval or execution, not only those on the first page. */
export function useOpenProposals(address: string | undefined) {
  const vault = useVault(address);
  return useAsync<ProposalDetails[]>(async () => (vault ? vault.openProposals() : []), [vault], 20_000);
}

export function useProposalReview(address: string | undefined, id: bigint | undefined) {
  const vault = useVault(address);
  const { registry, userAbis, session } = useApp();
  return useAsync<{ review: TransactionReview; details: ProposalDetails } | null>(
    async () => (vault && id !== undefined ? reviewProposal(vault, id, { registry, userAbis, from: session?.address ?? undefined }) : null),
    [vault, id, registry, userAbis, session?.address],
    15_000,
  );
}

/** Identifies a call list, so a review or an acknowledgement stays tied to the calls it covers. */
export function callsKey(calls: readonly { target: string; value: bigint; data: string }[] | null | undefined): string {
  return JSON.stringify((calls ?? []).map((c) => [c.target.toLowerCase(), c.value.toString(), c.data.toLowerCase()]));
}

/**
 * Review of a draft batch, recomputed when the calls change (debounced). While a new review is
 * pending the previous one stays on screen; `current` says whether `data` covers exactly `calls`,
 * so nothing is proposed that the user has not seen reviewed.
 */
export function useDraftReview(address: string | undefined, calls: Call[] | null) {
  const vault = useVault(address);
  const { registry, userAbis, session } = useApp();
  const key = useMemo(() => callsKey(calls), [calls]);
  const [debounced, setDebounced] = useState(key);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(key), 400);
    return () => clearTimeout(t);
  }, [key]);
  const state = useAsync<TransactionReview | null>(
    async () => (vault && calls && calls.length ? reviewDraft(vault, calls, { registry, userAbis, from: session?.address ?? undefined }) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [vault, debounced, registry, userAbis, session?.address],
  );
  return { ...state, current: Boolean(state.data) && callsKey(state.data?.rawCalls) === key };
}

export interface History extends HistoryPage {
  /**
   * Where the events came from. The indexer answers the whole history at once; a chain scan
   * answers a window of it; `none` means this build has no indexer and nothing was scanned,
   * because the caller asked for no blocks.
   */
  source: "indexer" | "chain" | "none";
}

const EMPTY_HISTORY: History = { events: [], scannedFrom: 0, scannedTo: 0, more: false, source: "none" };

/**
 * A vault's events, from the indexer when the build has one and from the chain otherwise.
 *
 * `maxBlocks` bounds the chain fallback. It has to be bounded by something: reading logs costs
 * time per block looked at rather than per event found, so the old scan - the whole range from the
 * factory's deployment to the head, in 5,000-block windows, four requests each - was 624 requests
 * and tens of minutes against the public endpoint, and it got worse every day the chain grew. It
 * ran on every vault Overview, which is why opening a vault felt like the app had hung.
 *
 * Zero means do not scan the chain at all: ask the indexer, and otherwise return nothing with
 * `source: "none"`. That is what a screen passes when history is not the reason the person opened
 * it - even one window costs about seven seconds on the public endpoint and usually answers "no
 * events in the last three hours", which is not worth making every vault screen wait for.
 *
 * Asking for more re-scans from the head rather than continuing where the last scan stopped. That
 * repeats work, but it keeps the window a pure function of the arguments: a cursor carried between
 * runs would have to survive a reload, a changed vault and a poll, and getting that wrong shows up
 * as missing events, which is worse than a slow button the person chose to press.
 */
export function useHistory(address: string | undefined, snapshot: VaultSnapshot | null | undefined, maxBlocks = HISTORY_BUDGET) {
  const { readProvider, config } = useApp();
  return useAsync<History>(async () => {
    if (!address || !snapshot) return EMPTY_HISTORY;
    if (config.indexerUrl) {
      try {
        const res = await fetch(`${config.indexerUrl.replace(/\/$/, "")}/v1/vaults/${address}/events?limit=200`);
        if (res.ok) {
          const body = (await res.json()) as { events: (Omit<VaultEvent, "proposalId"> & { proposalId: string | null })[] };
          const events = body.events.map((e) => ({ ...e, proposalId: e.proposalId === null ? null : BigInt(e.proposalId) }));
          return { events, scannedFrom: 0, scannedTo: snapshot.blockNumber, more: false, source: "indexer" };
        }
      } catch {
        // fall back to the chain
      }
    }
    if (maxBlocks <= 0) return EMPTY_HISTORY;
    const latest = await readProvider.getBlockNumber();
    const page = await vaultHistoryPage(
      readProvider,
      address,
      { aiGuard: snapshot.aiGuard, recoveryGuard: snapshot.recoveryGuard, freezeGuard: snapshot.freezeGuard },
      { toBlock: latest, fromBlock: config.chain.contracts?.deployBlock ?? 0, maxBlocks },
    );
    return { ...page, source: "chain" };
  }, [address, snapshot?.aiGuard, snapshot?.configEpoch, snapshot?.proposalCount, config.indexerUrl, maxBlocks]);
}

export function useRecoveryRequests(snapshot: VaultSnapshot | null | undefined) {
  const { readProvider } = useApp();
  return useAsync<RecoveryRequest[]>(async () => {
    if (!snapshot) return [];
    return new RecoveryGuardClient(snapshot.recoveryGuard, readProvider).requests(snapshot.address, 20);
  }, [snapshot?.address, snapshot?.recoveryGuard, snapshot?.configEpoch], 20_000);
}

export interface TxState {
  pending: string | null;
  error: string | null;
  lastHash: string | null;
}

/**
 * Sends a transaction from the connected wallet: re-checks the chain, sends, waits for the
 * receipt, reports the result and refreshes every view.
 */
export function useTransaction() {
  const { session: rendered, setSession, config, notify, refresh } = useApp();
  const [state, setState] = useState<TxState>({ pending: null, error: null, lastHash: null });
  // A flow can send several transactions (create a vault, then propose its settings): each one
  // uses the session as it is when it is sent, not as it was when the flow started.
  const sessionNow = useRef(rendered);
  sessionNow.current = rendered;

  const run = useCallback(
    async <T = void>(label: string, send: (signer: Signer) => Promise<ContractTransactionResponse>, after?: (receipt: Awaited<ReturnType<ContractTransactionResponse["wait"]>>) => T) => {
      const session = sessionNow.current;
      if (!session?.address) {
        const error = "Connect a wallet to do this";
        setState({ pending: null, error, lastHash: null });
        notify({ level: "error", message: error });
        return undefined;
      }
      setState({ pending: label, error: null, lastHash: null });
      try {
        const signer = await signerFor(session, config.chain);
        const tx = await send(signer);
        // The chain says who really signed. A wallet that signs with another account than the one
        // it is connected with is flagged at once, so the next step of a flow is not sent.
        const signedBy = typeof tx.from === "string" && isAddress(tx.from) ? getAddress(tx.from) : null;
        const otherAccount = signedBy && signedBy !== getAddress(session.address) ? signedBy : null;
        if (otherAccount) {
          const flag = (s: WalletSession | null) => (s && s.provider === session.provider ? { ...s, announcedAccount: otherAccount } : s);
          sessionNow.current = flag(sessionNow.current);
          setSession(flag);
        }
        setState({ pending: `${label} - waiting for confirmation`, error: null, lastHash: tx.hash });
        const receipt = await tx.wait();
        if (!receipt || receipt.status !== 1) throw new Error("The transaction failed on-chain");
        setState({ pending: null, error: null, lastHash: tx.hash });
        notify({ level: "success", message: `${label}: confirmed`, txHash: tx.hash });
        if (otherAccount) {
          notify({
            level: "error",
            message:
              `${label}: ${session.name} signed this with ${shortAccount(otherAccount)}, not ${shortAccount(session.address)} shown here. ` +
              `Switch ${session.name} to ${shortAccount(session.address)} before the next step.`,
          });
        }
        refresh();
        return after ? after(receipt) : undefined;
      } catch (error) {
        if (error instanceof AccountMismatchError && error.session !== session) setSession(error.session);
        // The vault refusing this account is the one failure the user can act on directly, and
        // "not allowed" does not say how. Here — unlike when the same error explains someone
        // else's collected signature — the account that was refused is the user's own, so say
        // what to do about it. The wallet's active account is what the chain saw, which is not
        // always the one on screen.
        const described = describeError(error);
        const message = described === NOT_AUTHORIZED ? "Connect signer wallet to manage this vault" : described;
        setState({ pending: null, error: message, lastHash: null });
        notify({ level: "error", message: `${label}: ${message}` });
        return undefined;
      }
    },
    [setSession, config.chain, notify, refresh],
  );

  return { ...state, run };
}

/** Runs a signing action (no transaction), e.g. an off-chain approval. */
export function useSigner() {
  const { session, setSession, config } = useApp();
  return useCallback(async () => {
    if (!session) throw new Error("Connect a wallet to do this");
    try {
      return await signerFor(session, config.chain);
    } catch (error) {
      if (error instanceof AccountMismatchError && error.session !== session) setSession(error.session);
      throw error;
    }
  }, [session, setSession, config.chain]);
}

/**
 * Re-renders the caller whenever the display currency changes, and returns the active one.
 *
 * Every fiat figure is formatted at render time from a USD value, so one subscription per view is
 * enough: switching currency in Settings updates the dashboard, the vault rows and any other
 * price in the same tick.
 */
export function useDisplayCurrency(): DisplayCurrency {
  // The tick is what makes this fire for a PRICE change. Every fiat figure in the app is rendered
  // synchronously from lithoUsd(), so when a fetched LITHO price lands there is nothing in the
  // currency code to differ -- setCode(getDisplayCurrency()) stored the same string and React
  // bailed out, leaving the whole app on the fallback price until something else re-rendered it.
  const [state, setState] = useState(() => ({ code: getDisplayCurrency(), tick: 0 }));
  useEffect(() => subscribeFx(() => setState((s) => ({ code: getDisplayCurrency(), tick: s.tick + 1 }))), []);
  return state.code;
}

export interface LithicHolding {
  token: TokenInfo;
  balance: bigint;
}

/**
 * The vault's balance of each native LithoVM (Lithic) token this release knows for the chain.
 *
 * Only tokens the release has verified are read: a Lithic token cannot be found by scanning for
 * EVM code or `Transfer` logs on its own address, since it has neither, so there is no honest way
 * to discover holdings — the list is the list. A token whose read fails is left out rather than
 * shown as a zero balance, which would be indistinguishable from "we could not ask".
 */
export function useLithicBalances(vault: string | undefined) {
  const { readProvider, config } = useApp();
  const tokens = useMemo(() => config.knownTokens.filter((t) => t.kind === "lithic-ft"), [config.knownTokens]);
  return useAsync<LithicHolding[]>(
    async () => {
      if (!vault || !tokens.length) return [];
      const caller = { call: (tx: { to: string; data: string; from?: string }) => readProvider.call(tx) };
      const held = await Promise.all(
        tokens.map(async (token) => {
          try {
            return { token, balance: await lithicBalanceOf(caller, token.address, vault) };
          } catch {
            return null;
          }
        }),
      );
      return held.filter((h): h is LithicHolding => h !== null);
    },
    [vault, tokens.map((t) => t.address).join(","), readProvider],
  );
}

/**
 * The vault's balance of each ERC-20 this release knows for the chain.
 *
 * Lithosphere carries both kinds of LEP100: the Lithic ones above, and ordinary ERC-20s like
 * WLITHO. Nothing read the second kind, so a vault holding WLITHO — a token in this release's own
 * verified list — showed no sign of it anywhere in the app.
 *
 * Only a balance above zero is returned. That differs from the Lithic list above on purpose: a
 * Lithic row at zero tells a signer the vault CAN hold that token, which is worth saying for an
 * asset whose transfers need the gateway, while an ERC-20 at zero is just a row about nothing.
 *
 * A token whose read fails is left out rather than shown as a zero balance, which would be
 * indistinguishable from "we could not ask" — the rule the Lithic reader already follows.
 */
export function useErc20Balances(vault: string | undefined) {
  const { readProvider, config } = useApp();
  const tokens = useMemo(() => config.knownTokens.filter((t) => t.kind === "erc20"), [config.knownTokens]);
  return useAsync<LithicHolding[]>(
    async () => {
      if (!vault || !tokens.length) return [];
      const held = await Promise.all(
        tokens.map(async (token) => {
          try {
            // Ask whether there is a contract there BEFORE believing an answer. An address with
            // no code returns empty data and the decode throws, which would be enough on its own
            // — except that the low addresses are precompiles: ecrecover, sha256 and ripemd160
            // all answer a balanceOf call with 32 well-formed bytes, which decode into an
            // enormous balance for a token that does not exist. A list is written by people and
            // a typo lands somewhere; this is what stops that from becoming a holding.
            if ((await readProvider.getCode(token.address)) === "0x") return null;
            const raw = await new Contract(token.address, ERC20_ABI, readProvider).getFunction("balanceOf").staticCall(vault);
            return { token, balance: BigInt(raw) };
          } catch {
            return null;
          }
        }),
      );
      return held.filter((h): h is LithicHolding => h !== null && h.balance > 0n);
    },
    [vault, tokens.map((t) => t.address).join(","), readProvider],
  );
}

/**
 * Why a Lithic transfer would fail, read before it is proposed.
 *
 * Worth the round trips: a failed Lithic call carries no reason at all — status 0, empty revert
 * data, no event — so without asking first, a signer who approves an impossible transfer learns
 * only that it "failed" after the timelock has already run.
 */
export function useLithicTransferBlockers(token: string | undefined, from: string | undefined, to: string, amount: bigint | null) {
  const { readProvider } = useApp();
  return useAsync<string[]>(
    async () => {
      if (!token || !from || !isAddress(to) || amount === null) return [];
      const caller = { call: (tx: { to: string; data: string; from?: string }) => readProvider.call(tx) };
      return lithicTransferBlockers(caller, token, from, to, amount);
    },
    [token, from, to, amount?.toString() ?? "", readProvider],
  );
}
