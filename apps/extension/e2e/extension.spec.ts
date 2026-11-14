import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect, test, type BrowserContext } from "@playwright/test";
import { HDNodeWallet, JsonRpcProvider, Wallet, parseEther } from "ethers";
// The address module alone: the SDK index also loads JSON token lists, which Node needs import attributes for.
import { fromLithoAddress, shortAccount } from "../../../packages/sdk/src/address";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "../dist");
const state = JSON.parse(readFileSync(path.join(here, ".state.json"), "utf8")) as { rpcUrl: string; factory: string };
const APP_ORIGIN = "http://127.0.0.1:4174";
const MNEMONIC = "test test test test test test test test test test test junk";
const provider = new JsonRpcProvider(state.rpcUrl, undefined, { staticNetwork: true, cacheTimeout: -1 });
const account = (i: number) => HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).connect(provider);

async function launch(opts: { impostor?: boolean; account: string }) {
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
  });
  // The "Thanos app" tab: a page on the configured origin with a test wallet announcing itself as Thanos Wallet.
  await context.addInitScript(
    ({ rpcUrl, account, impostor }) => {
      if (!location.origin.startsWith("http://127.0.0.1:417")) return;
      const make = (uuid: string) => ({
        info: { uuid, name: "Thanos Wallet", icon: "data:image/png;base64,AA==", rdns: "fi.thanos.wallet" },
        provider: {
          async request({ method, params }: { method: string; params?: unknown[] }) {
            if (method === "eth_requestAccounts" || method === "eth_accounts") return [account];
            if (method === "eth_chainId") return "0x7a69";
            if (method === "wallet_switchEthereumChain") return null;
            const res = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params ?? [] }) });
            const body = await res.json();
            if (body.error) throw new Error(body.error.message);
            return body.result;
          },
        },
      });
      const wallets = impostor ? [make("a1b2c3d4-0000-4000-8000-000000000001"), make("a1b2c3d4-0000-4000-8000-000000000002")] : [make("a1b2c3d4-0000-4000-8000-000000000001")];
      window.addEventListener("eip6963:requestProvider", () => wallets.forEach((w) => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: w }))));
    },
    { rpcUrl: state.rpcUrl, account: opts.account, impostor: opts.impostor ?? false },
  );
  let [worker] = context.serviceWorkers();
  worker ??= await context.waitForEvent("serviceworker");
  const extensionId = new URL(worker.url()).host;
  return { context, extensionId };
}

async function openExtension(context: BrowserContext, extensionId: string) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/app.html`);
  await expect(page.getByTestId("network-badge")).toHaveText("Local test chain");
  return page;
}

test("the extension signs through Thanos Wallet in the app tab: create a vault, propose and execute", async () => {
  const alice = account(1);
  const { context, extensionId } = await launch({ account: alice.address });
  const appTab = await context.newPage();
  await appTab.goto(`${APP_ORIGIN}/`);
  const page = await openExtension(context, extensionId);

  await page.getByTestId("connect").click();
  await page.getByTestId("connector-thanos-tab").click();
  await expect(page.getByTestId("wallet-address")).toHaveText(shortAccount(alice.address));

  await page.goto(`chrome-extension://${extensionId}/app.html#/create`);
  await page.getByTestId("signer-0").fill(alice.address);
  await page.getByTestId("signer-1").fill(account(2).address);
  await page.locator(".signer-row").nth(2).getByRole("button", { name: "Remove" }).click();
  await page.getByTestId("threshold").fill("1");
  await page.getByTestId("create-vault").click();
  // The app writes litho1… into the address bar; this test works in 0x, so convert it back.
  await page.waitForURL(/#\/v\/litho1[0-9a-z]+/);
  const vault = fromLithoAddress(page.url().match(/#\/v\/(litho1[0-9a-z]+)/)![1]!);
  await (await account(0).sendTransaction({ to: vault, value: parseEther("2") })).wait();

  const recipient = Wallet.createRandom().address;
  await page.goto(`chrome-extension://${extensionId}/app.html#/v/${vault}/new`);
  await page.getByTestId("draft-to").fill(recipient);
  await page.getByTestId("draft-amount").fill("0.75");
  await expect(page.getByTestId("review-simulation")).toContainText("succeeded");
  await page.getByTestId("propose").click();
  await page.waitForURL(/\/proposals\/\d+/);
  await page.getByTestId("execute").click();
  await expect(page.getByTestId("state-badge").first()).toHaveText("Executed");
  expect(await provider.getBalance(recipient)).toBe(parseEther("0.75"));
  await context.close();
});

test("the bridge refuses tabs on other origins and impostor wallets", async () => {
  const other = await launch({ account: account(1).address });
  const otherTab = await other.context.newPage();
  await otherTab.goto("http://127.0.0.1:4175/");
  const page = await openExtension(other.context, other.extensionId);
  await page.getByTestId("connect").click();
  await page.getByTestId("connector-thanos-tab").click();
  await expect(page.getByRole("alert")).toContainText(`Open ${APP_ORIGIN} in a browser tab`);
  await other.context.close();

  const spoof = await launch({ account: account(1).address, impostor: true });
  const appTab = await spoof.context.newPage();
  await appTab.goto(`${APP_ORIGIN}/`);
  const page2 = await openExtension(spoof.context, spoof.extensionId);
  await page2.getByTestId("connect").click();
  await page2.getByTestId("connector-thanos-tab").click();
  await expect(page2.getByRole("alert")).toContainText("More than one extension claims to be Thanos Wallet");
  await spoof.context.close();
});
