// Builds and verifies a chain's token list (packages/sdk/src/token-lists/<chainId>.json), in the
// format shared with Thanos Wallet. Read-only on the chain; it only writes the list file.
//
//   NETWORK=mainnet npm run token-list -w @litho-vault/launch -- fetch    explorer tokens → list (unverified)
//   NETWORK=mainnet npm run token-list -w @litho-vault/launch -- verify   check every entry on-chain
//   LIST=path/to/list.json …                                             another file (e.g. the client's)
//
// fetch reads EXPLORER_URL (mainnet: https://lithoscan.ai) and tries /api/tokens, then Blockscout's
// /api/v2/tokens. verify reads each entry from the chain: code must exist at the address and
// symbol() and decimals() must match the list; name and symbol are then taken from the contract.
// Entries that fail stay in the file with verified: false, and the apps never load them.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Contract, getAddress, isAddress, type JsonRpcProvider, type Provider } from "ethers";
import { lithicTokenInfo, sanitize, tokenListProblems, type TokenListFile } from "@litho-vault/sdk";
import { connect, targetFromEnv } from "../src";

type Entry = TokenListFile["tokens"][number];
const here = path.dirname(fileURLToPath(import.meta.url));
const target = targetFromEnv();
const file = process.env.LIST?.trim() || path.resolve(here, "../../sdk/src/token-lists", `${target.chainId}.json`);
const today = new Date().toISOString().slice(0, 10);

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

/** Token rows from an explorer response, whatever the explorer software calls the fields. */
function rows(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) return body as Record<string, unknown>[];
  const o = body as Record<string, unknown>;
  for (const key of ["items", "tokens", "result", "data"]) if (Array.isArray(o?.[key])) return o[key] as Record<string, unknown>[];
  return [];
}

function toEntry(row: Record<string, unknown>): Entry | null {
  const type = String(row.type ?? row.token_type ?? "ERC-20").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!["ERC20", "LEP100", "TOKEN"].includes(type)) return null;
  const address = String(row.address ?? row.address_hash ?? row.contractAddress ?? row.contract_address ?? row.hash ?? "");
  if (!isAddress(address)) return null;
  return { symbol: String(row.symbol ?? ""), name: String(row.name ?? ""), decimals: Number(row.decimals ?? 18), address: getAddress(address), verified: false };
}

/** Shows what an explorer answers on the usual token endpoints, so a new format can be supported. */
async function probe(explorer: string) {
  const base = explorer.replace(/\/$/, "");
  const paths = ["/api/tokens", "/api/tokens?limit=5", "/api/v1/tokens", "/api/v2/tokens", "/api/token/list", "/api/v2/tokens?type=ERC-20", "/api?module=token&action=tokenlist", "/tokens"];
  console.log(`Probing ${base}:`);
  for (const p of paths) {
    try {
      const res = await fetch(`${base}${p}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
      const body = (await res.text()).replace(/\s+/g, " ").slice(0, 700);
      console.log(`  ${p} → HTTP ${res.status} ${res.headers.get("content-type") ?? ""}\n    ${body}`);
    } catch (error) {
      console.log(`  ${p} → ${(error as Error).message}`);
    }
  }
}

async function fetchFromExplorer(explorer: string): Promise<{ source: string; tokens: Entry[]; nativeOnly?: boolean }> {
  const base = explorer.replace(/\/$/, "");
  try {
    const all = rows(await getJson(`${base}/api/tokens`));
    const tokens = all.map(toEntry).filter((t): t is Entry => t !== null);
    if (tokens.length) return { source: `${base}/api/tokens`, tokens };
    if (all.length && all.every((r) => String(r.type ?? "").toLowerCase() === "native")) return { source: `${base}/api/tokens`, tokens, nativeOnly: true };
  } catch (error) {
    console.warn(`  ${base}/api/tokens: ${(error as Error).message}`);
  }
  if (process.env.PROBE === "1") await probe(base);
  // Blockscout v2, page by page.
  const tokens: Entry[] = [];
  let query = "type=ERC-20";
  for (let page = 0; page < 50 && query; page++) {
    let body: { next_page_params?: Record<string, unknown> | null };
    try {
      body = (await getJson(`${base}/api/v2/tokens?${query}`)) as typeof body;
    } catch (error) {
      if (page > 0) throw error;
      console.warn(`  ${(error as Error).message}`);
      return { source: `${base}/api/v2/tokens`, tokens };
    }
    tokens.push(...rows(body).map(toEntry).filter((t): t is Entry => t !== null));
    query = body.next_page_params ? new URLSearchParams(Object.entries(body.next_page_params).map(([k, v]) => [k, String(v)])).toString() : "";
  }
  return { source: `${base}/api/v2/tokens`, tokens };
}

/**
 * Verifies a native LithoVM (Lithic) token through the gateway.
 *
 * Nothing about the ERC-20 path applies: the address holds no EVM code, so a code check would
 * reject a perfectly good token, and `decimals()` answers a `u64` rather than a `uint8`. The
 * return TYPE of each read is checked as well as its value, because a Lithic selector does not
 * carry the return type — a contract that answers `decimals()` with anything but a `u64` is not
 * the convention LAX defines, whatever it calls itself.
 */
async function verifyLithicEntry(provider: Provider, t: Entry): Promise<{ entry: Entry; problem: string | null }> {
  const caller = { call: (tx: { to: string; data: string; from?: string }) => provider.call(tx) };
  let info: Awaited<ReturnType<typeof lithicTokenInfo>>;
  try {
    info = await lithicTokenInfo(caller, t.address);
  } catch (error) {
    return { entry: { ...t, verified: false }, problem: `the gateway did not answer: ${String((error as Error).message).slice(0, 120)}` };
  }
  if (!info) {
    return { entry: { ...t, verified: false }, problem: "the gateway read no Lithic token here (name, symbol, decimals, total_supply and balance_of must all answer with their documented types)" };
  }
  const onChain: Entry = { symbol: sanitize(info.symbol, 16), name: sanitize(info.name, 48), decimals: info.decimals, address: t.address, verified: false, type: "lithic-ft" };
  if (onChain.symbol !== info.symbol || onChain.name !== info.name) {
    return { entry: onChain, problem: "the contract's symbol or name has hidden characters or is too long" };
  }
  if (t.symbol && onChain.symbol !== t.symbol) return { entry: onChain, problem: `the list says ${t.symbol}, the contract says ${onChain.symbol}` };
  if (onChain.decimals !== t.decimals) return { entry: onChain, problem: `the list says ${t.decimals} decimals, the contract says ${onChain.decimals}` };
  return { entry: { ...onChain, verified: true }, problem: null };
}

async function verifyEntry(provider: Provider, t: Entry): Promise<{ entry: Entry; problem: string | null }> {
  if (t.type === "lithic-ft") return verifyLithicEntry(provider, t);
  const code = await provider.getCode(t.address);
  if (code === "0x") return { entry: { ...t, verified: false }, problem: "no contract at this address" };
  const c = new Contract(t.address, ["function symbol() view returns (string)", "function name() view returns (string)", "function decimals() view returns (uint8)"], provider);
  const read = async <T>(fn: string): Promise<T | null> => c.getFunction(fn).staticCall().then((v) => v as T).catch(() => null);
  const [symbol, name, decimals] = await Promise.all([read<string>("symbol"), read<string>("name"), read<bigint>("decimals")]);
  if (symbol === null || decimals === null) return { entry: { ...t, verified: false }, problem: "symbol() or decimals() cannot be read" };
  const onChain: Entry = { symbol: sanitize(symbol, 16), name: name === null ? t.name : sanitize(name, 48), decimals: Number(decimals), address: t.address, verified: false };
  if (onChain.symbol !== symbol || (name !== null && onChain.name !== name)) return { entry: onChain, problem: "the contract's symbol or name has hidden characters or is too long" };
  if (t.symbol && onChain.symbol !== t.symbol) return { entry: onChain, problem: `the list says ${t.symbol}, the contract says ${onChain.symbol}` };
  if (onChain.decimals !== t.decimals) return { entry: onChain, problem: `the list says ${t.decimals} decimals, the contract says ${onChain.decimals}` };
  return { entry: { ...onChain, verified: true }, problem: null };
}

const command = process.argv[2];
/** The RPC is only needed to verify, and it has been timing out: retry before giving up. */
async function connectWithRetry(): Promise<JsonRpcProvider> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await connect(target);
    } catch (error) {
      if (attempt >= 6 || /expected/.test((error as Error).message)) throw error;
      const delay = 5_000 * attempt;
      console.warn(`  RPC not answering (attempt ${attempt}), retrying in ${delay / 1000}s: ${String((error as Error).message).split("\n")[0]!.slice(0, 160)}`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

let provider: JsonRpcProvider | null = null;
try {
  let list: TokenListFile;
  if (command === "fetch") {
    const explorer = process.env.EXPLORER_URL?.trim() || target.explorerUrl;
    if (!explorer) throw new Error("Set EXPLORER_URL");
    const fetched = await fetchFromExplorer(explorer);
    if (!fetched.tokens.length && fetched.nativeOnly) {
      // The explorer answered, and lists only the native coin: a valid, empty list.
      console.log(`${fetched.source} lists no token contracts yet (native coin only)`);
    } else if (!fetched.tokens.length) {
      await probe(explorer);
      throw new Error(`${explorer} returned no tokens in a known format (see the responses above)`);
    }
    // Native LithoVM (Lithic) entries survive a fetch. An explorer enumerates EVM token
    // contracts; a Lithic token has no EVM code to enumerate, so it can only ever be absent from
    // the fetch — and replacing the list wholesale would delete it every time anyone refreshed
    // the list. They come back unverified, so `verify` has to re-establish them through the
    // gateway rather than inheriting a flag from the file.
    let carried: Entry[] = [];
    try {
      const existing = JSON.parse(await readFile(file, "utf8")) as TokenListFile;
      carried = (existing.tokens ?? []).filter((t) => t.type === "lithic-ft").map((t) => ({ ...t, verified: false }));
      const lithicAddresses = new Set(carried.map((t) => t.address.toLowerCase()));
      // An explorer that lists a Lithic contract lists it as an ERC-20, because that is the only
      // kind of token it models — LithoScan does exactly this for LAX. Taking its word sends the
      // entry down the ERC-20 path, which looks for EVM code a Lithic contract does not have, so
      // the token fails verification for ever. Our typed entry wins on those addresses.
      fetched.tokens = fetched.tokens.filter((t) => !lithicAddresses.has(t.address.toLowerCase()));
    } catch {
      carried = []; // no list yet, or an unreadable one: the fetch stands on its own
    }
    // Fetched entries are never verified: run verify next.
    const source = carried.length
      ? `${fetched.source}; plus ${carried.length} native LithoVM (Lithic) token(s) from the previous list, which an explorer either cannot enumerate or mis-reports as an ERC-20`
      : fetched.source;
    list = { chainId: target.chainId, source, fetchedAt: today, tokens: [...fetched.tokens, ...carried] };
    console.log(`Fetched ${fetched.tokens.length} tokens from ${fetched.source}${carried.length ? `, kept ${carried.length} Lithic token(s)` : ""}`);
  } else if (command === "verify") {
    list = JSON.parse(await readFile(file, "utf8")) as TokenListFile;
    if (list.chainId !== target.chainId) throw new Error(`${file} is for chain ${list.chainId}, but the RPC is chain ${target.chainId}`);
    const checked = [];
    if (list.tokens.length) provider = await connectWithRetry();
    for (const t of list.tokens) checked.push(await verifyEntry(provider!, t));
    list = { ...list, tokens: checked.map((c) => c.entry) };
    for (const c of checked) console.log(`  ${c.problem ? "FAIL" : "ok  "} ${c.entry.symbol.padEnd(10)} ${c.entry.address}${c.problem ? `: ${c.problem}` : ""}`);
    console.log(`${checked.filter((c) => !c.problem).length} of ${checked.length} verified on chain ${target.chainId}`);
  } else {
    throw new Error("Usage: token-list fetch | verify");
  }
  const problems = tokenListProblems(list, target.chainId);
  if (problems.length) console.warn(`List problems (fix before release):\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  await writeFile(file, `${JSON.stringify(list, null, 2)}\n`);
  console.log(`Written ${file}`);
  if (process.env.PRINT_LIST === "1") console.log(`----- ${path.basename(file)} -----\n${JSON.stringify(list, null, 2)}\n-----`);
} catch (error) {
  console.error(`Error: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  provider?.destroy();
}
