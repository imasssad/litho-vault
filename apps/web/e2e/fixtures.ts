import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Browser, type Page } from "@playwright/test";
import { Contract, HDNodeWallet, JsonRpcProvider, parseEther } from "ethers";
// The address module alone: the SDK index also loads JSON token lists, which Node needs import attributes for.
import { fromLithoAddress } from "../../../packages/sdk/src/address";

const here = path.dirname(fileURLToPath(import.meta.url));
export const state = JSON.parse(readFileSync(path.join(here, ".state.json"), "utf8")) as {
  rpcUrl: string;
  factory: string;
  lens: string;
  aiGuard: string;
  recoveryGuard: string;
  token: string;
  recorder: string;
};

const MNEMONIC = "test test test test test test test test test test test junk";
export const provider = new JsonRpcProvider(state.rpcUrl, undefined, { staticNetwork: true, cacheTimeout: -1 });
export const wallet = (i: number) => HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).connect(provider);
export const addressOf = (i: number) => wallet(i).address;

export interface InjectOptions {
  account: string;
  chainId?: number;
  refuseSwitch?: boolean;
  name?: string;
  rdns?: string;
  /** Announce a second provider claiming the same identity (spoofing test). */
  impostor?: boolean;
  /** "legacy": only window.thanos, no EIP-6963; "late": announces itself 2 s after load. */
  mode?: "eip6963" | "legacy" | "late";
  /** Sign transactions as this account whatever `from` says (Thanos Wallet signs with its active account). */
  signAs?: string;
  /** Refuse wallet_requestPermissions (the user rejects the connect prompt). */
  rejectPermissions?: boolean;
}

/** Injects an EIP-6963 test wallet that forwards to the local Hardhat node (which signs for its accounts). */
export async function injectWallet(page: Page, opts: InjectOptions) {
  await page.addInitScript(
    ({ rpcUrl, account, chainId, refuseSwitch, name, rdns, impostor, mode, signAs, rejectPermissions }) => {
      // Every method the page asks for, in order (window.__walletCalls).
      const calls: string[] = ((window as unknown as { __walletCalls?: string[] }).__walletCalls ??= []);
      const make = (uuid: string, walletName: string) => {
        let chain = chainId;
        const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
        const provider = {
          async request({ method, params }: { method: string; params?: unknown[] }) {
            calls.push(method);
            if (method === "wallet_requestPermissions") {
              if (rejectPermissions) throw Object.assign(new Error("User rejected the request"), { code: 4001 });
              return [{ parentCapability: "eth_accounts", caveats: [{ type: "restrictReturnedAccounts", value: [account] }] }];
            }
            if (method === "eth_requestAccounts" || method === "eth_accounts") return [account];
            if (method === "eth_chainId") return `0x${chain.toString(16)}`;
            if (method === "wallet_switchEthereumChain") {
              if (refuseSwitch) throw Object.assign(new Error("User rejected the request"), { code: 4001 });
              chain = parseInt((params as { chainId: string }[])[0]!.chainId, 16);
              return null;
            }
            if (method === "wallet_addEthereumChain" || method === "wallet_revokePermissions") return null;
            if (method === "eth_sendTransaction" && signAs) params = [{ ...(params as object[])[0], from: signAs }];
            const res = await fetch(rpcUrl, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params: params ?? [] }),
            });
            const body = await res.json();
            if (body.error) throw Object.assign(new Error(body.error.message), { code: body.error.code, data: body.error.data?.data ?? body.error.data });
            return body.result;
          },
          on(event: string, fn: (...args: unknown[]) => void) {
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event)!.add(fn);
          },
          removeListener(event: string, fn: (...args: unknown[]) => void) {
            listeners.get(event)?.delete(fn);
          },
        };
        // Lets a test make the wallet emit an event (e.g. accountsChanged) without changing eth_accounts.
        (window as unknown as { __walletEmit?: (event: string, ...args: unknown[]) => void }).__walletEmit ??= (event, ...args) =>
          listeners.get(event)?.forEach((fn) => fn(...args));
        const icon = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxIDEiLz4=";
        return { info: { uuid, name: walletName, icon, rdns }, provider };
      };
      const wallets = [make("0f6e3a1c-2b4d-4e5f-8a9b-1c2d3e4f5a6b", name)];
      if (impostor) wallets.push(make("1f6e3a1c-2b4d-4e5f-8a9b-1c2d3e4f5a6b", name));
      if (mode === "legacy") {
        // Like Thanos Wallet on a page where its EIP-6963 announcement fails.
        (window as unknown as { thanos: unknown }).thanos = wallets[0]!.provider;
        return;
      }
      const announce = () => wallets.forEach((w) => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze(w) })));
      if (mode === "late") {
        setTimeout(() => {
          announce();
          window.addEventListener("eip6963:requestProvider", announce);
        }, 2_000);
        return;
      }
      window.addEventListener("eip6963:requestProvider", announce);
    },
    {
      rpcUrl: state.rpcUrl,
      account: opts.account,
      chainId: opts.chainId ?? 31337,
      refuseSwitch: opts.refuseSwitch ?? false,
      name: opts.name ?? "Thanos Wallet",
      rdns: opts.rdns ?? "fi.thanos.wallet",
      impostor: opts.impostor ?? false,
      mode: opts.mode ?? "eip6963",
      signAs: opts.signAs ?? null,
      rejectPermissions: opts.rejectPermissions ?? false,
    },
  );
}

/** A fresh browser context for one signer, with the app open and the wallet connected. */
export async function signerPage(browser: Browser, index: number, path = "/") {
  const context = await browser.newContext();
  const page = await context.newPage();
  await stubPrices(page);
  await injectWallet(page, { account: addressOf(index) });
  await page.goto(`/app#${path}`);
  await connect(page);
  return page;
}

/**
 * What Ignite answers when the app asks what an asset is worth.
 *
 * Every signer page gets this, because without it these specs price LAX **and LITHO** from the
 * real venue: the figures would then depend on the market at the moment the suite ran and on
 * whether the runner can reach api.ignite.trade at all — the same run passing in CI and failing
 * on a laptop. Since LITHO is what every fiat figure in the app rests on, an unstubbed run would
 * make almost every dollar assertion in this suite float.
 *
 * The default is an unreachable venue, so each asset resolves to its own fallback: LAX to its
 * contractual peg of $1.001, LITHO to its TGE price of $6.80. Those are the assumptions the
 * figures in these specs are written against.
 *
 * Pass prices to quote from a market instead — deliberately nowhere near the fallbacks, so a
 * regression that quietly falls back shows up as a different figure, not a rounding difference.
 *
 * The request only reaches this handler because apps/web/csp.ts allows the host: a CSP that
 * refused it would be blocked in the page, before Playwright's routing.
 */
export async function stubPrices(page: Page, prices: { lax?: number; litho?: number } = {}) {
  const quotes = Object.entries(prices).filter(([, usd]) => typeof usd === "number");
  await page.route(/^https:\/\/api\.ignite\.trade\//, async (route) => {
    if (quotes.length === 0) return route.abort("connectionrefused");
    if (route.request().url().includes("/v1/market-data/tickers")) {
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(
          quotes.map(([symbol, usd]) => ({
            ticker_id: `${symbol.toUpperCase()}_USDC`,
            base_currency: symbol.toUpperCase(),
            target_currency: "USDC",
            last_price: String(usd),
          })),
        ),
      });
    }
    // Anything else the pricer reaches for (the pairs list, a book) answers empty: the tickers
    // above are enough, and an unstubbed route would go to the real venue. An asset not quoted
    // here therefore falls back, which is what a venue that does not list it would produce.
    return route.fulfill({ contentType: "application/json", body: "[]" });
  });
}

/** Picks `value` in the dropdown (components/common.tsx Select) with test id `testId`. */
export async function choose(page: Page, testId: string, value: string) {
  await page.getByTestId(testId).click();
  await page.locator(`[data-testid="${testId}-option"][data-value="${value}"]`).click();
  await expect(page.getByTestId(testId)).toHaveAttribute("data-value", testId.endsWith("-book") ? "" : value);
}

export async function connect(page: Page, rdns = "fi.thanos.wallet") {
  await page.getByTestId("connect").click();
  await page.getByTestId(`wallet-${rdns}`).first().click();
  await expect(page.getByTestId("wallet-address")).toBeVisible();
}

export async function fund(address: string, amount = "10") {
  const tx = await wallet(0).sendTransaction({ to: address, value: parseEther(amount) });
  await tx.wait();
}

export async function mintToken(to: string, amount: bigint) {
  const token = new Contract(state.token, ["function mint(address,uint256)"], wallet(0));
  await (await token.getFunction("mint")(to, amount)).wait();
}

export async function increaseTime(seconds: number) {
  await provider.send("evm_increaseTime", [seconds]);
  await provider.send("evm_mine", []);
}

/** Creates a vault through the UI and returns its address. */
export async function createVaultViaUi(page: Page, signers: number[], threshold: number, name = "E2E vault") {
  await page.goto("/app#/create");
  await page.getByTestId("vault-name").fill(name);
  for (let i = 0; i < signers.length; i++) {
    if (i >= 3) await page.getByTestId("add-signer-row").click();
    await page.getByTestId(`signer-${i}`).fill(addressOf(signers[i]!));
  }
  // Remove unused default rows.
  const rows = await page.locator(".signer-row").count();
  for (let i = rows - 1; i >= signers.length; i--) await page.locator(".signer-row").nth(i).getByRole("button", { name: "Remove" }).click();
  await page.getByTestId("threshold").fill(String(threshold));
  await page.getByTestId("create-vault").click();
  // The app writes litho1… into the address bar; the tests work in 0x, so convert it back.
  await page.waitForURL(/#\/v\/litho1[0-9a-z]+/, { timeout: 30_000 });
  return fromLithoAddress(page.url().match(/#\/v\/(litho1[0-9a-z]+)/)![1]!);
}
