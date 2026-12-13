import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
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

/**
 * The nav bar must be as tall as its contents and no taller.
 *
 * In the extension the sidebar is laid out as a horizontal bar, which makes
 * `.app-extension` a one-column grid with two auto rows. A grid's default
 * `align-content: stretch` grows auto rows to fill the container, so the bar
 * took half the leftover height: a 190px slab in the tab, and ~180px of a 600px
 * popup, with the nav squeezed against the top and dead space under it. Nothing
 * else here noticed, because every element was present, visible and clickable --
 * only the geometry was wrong.
 */
async function barIsContentHeight(page: Page) {
  const bar = await page.evaluate(() => {
    const el = document.querySelector(".app-extension .sidebar") as HTMLElement;
    const boxes = [...el.children].map((c) => c.getBoundingClientRect()).filter((r) => r.height > 0);
    const style = getComputedStyle(el);
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    return {
      height: el.getBoundingClientRect().height,
      needed: Math.max(...boxes.map((r) => r.bottom)) - Math.min(...boxes.map((r) => r.top)) + padding,
    };
  });
  // A pixel of slack for sub-pixel rounding; the failure this guards against was 115px of slack.
  expect(bar.height).toBeLessThanOrEqual(bar.needed + 2);
}

/**
 * The two panel surfaces put the nav in a bottom tab bar, as Thanos Wallet does:
 * on a panel hanging off the toolbar the thumb is at the bottom, and the top of a
 * 560px panel is worth more to content than to navigation. The expanded tab keeps
 * the top nav, because a bar pinned across 1200px of window is a strip of nothing.
 */
async function navIsBottomTabBar(page: Page, expected: "bottom" | "top") {
  const nav = await page.evaluate(() => {
    const el = document.querySelector(".app-extension .sidenav") as HTMLElement;
    const r = el.getBoundingClientRect();
    const links = [...el.querySelectorAll(".sidenav-link")] as HTMLElement[];
    return {
      fixed: getComputedStyle(el).position === "fixed",
      gapBelow: Math.round(window.innerHeight - r.bottom),
      // Every link keeps its full name for assistive tech even where the visible label is short.
      names: links.map((a) => a.getAttribute("aria-label")),
      clipped: links.some((a) => a.scrollWidth > a.clientWidth + 1),
    };
  });
  expect(nav.names).toEqual(["Vaults", "Create vault", "Import vault", "Address book", "Settings"]);
  expect(nav.clipped).toBe(false);
  if (expected === "bottom") {
    expect(nav.fixed).toBe(true);
    expect(nav.gapBelow).toBe(0);
  } else {
    expect(nav.fixed).toBe(false);
  }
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

/**
 * The three surfaces of src/layout.ts, from one built page.
 *
 * What would break without this: the side panel is registered in the manifest
 * as `popup.html?sidepanel=1`, so a change that drops the query string, or the
 * attribute it sets, leaves the panel rendering at the popup's fixed 780px and
 * scrolling sideways inside a ~400px dock — which looks like a styling bug and
 * is actually a lost entrypoint. Asserting the attribute and the measured width
 * catches both.
 */
test("one page serves the popup, the dock and the full tab, each at its own width", async () => {
  const { context, extensionId } = await launch({ account: account(0).address });

  // The action popup: fixed width, and the only surface that offers to escape
  // itself (Chrome closes it on any outside click).
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 1000, height: 700 });
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect(popup.getByTestId("network-badge")).toHaveText("Local test chain");
  await expect(popup.getByTestId("dock-side-panel")).toBeVisible();
  await expect(popup.getByTestId("open-full-view")).toBeVisible();
  expect(await popup.evaluate(() => document.documentElement.dataset.sidepanel ?? null)).toBeNull();
  expect(await popup.evaluate(() => document.documentElement.dataset.expanded ?? null)).toBeNull();
  expect(await popup.evaluate(() => document.body.clientWidth)).toBe(780);
  await barIsContentHeight(popup);
  await navIsBottomTabBar(popup, "bottom");

  // The side panel: same page, told to fill whatever width the dock has. The
  // 780px clamp must NOT apply, or the content scrolls sideways in the dock.
  const panel = await context.newPage();
  await panel.setViewportSize({ width: 400, height: 700 });
  await panel.goto(`chrome-extension://${extensionId}/popup.html?sidepanel=1`);
  await expect(panel.getByTestId("network-badge")).toHaveText("Local test chain");
  expect(await panel.evaluate(() => document.documentElement.dataset.sidepanel)).toBe("1");
  expect(await panel.evaluate(() => document.body.clientWidth)).toBe(400);
  await barIsContentHeight(panel);
  await navIsBottomTabBar(panel, "bottom");
  // Nothing to escape from: the dock already persists.
  await expect(panel.getByTestId("dock-side-panel")).toHaveCount(0);

  // The full tab, which is what app.html has always been.
  const full = await context.newPage();
  await full.setViewportSize({ width: 1200, height: 800 });
  await full.goto(`chrome-extension://${extensionId}/app.html`);
  await expect(full.getByTestId("network-badge")).toHaveText("Local test chain");
  expect(await full.evaluate(() => document.documentElement.dataset.expanded)).toBe("1");
  expect(await full.evaluate(() => document.body.clientWidth)).toBe(1200);
  await barIsContentHeight(full);
  await navIsBottomTabBar(full, "top");
  await expect(full.getByTestId("dock-side-panel")).toHaveCount(0);

  await context.close();
});
