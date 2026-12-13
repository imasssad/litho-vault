import { expect, test } from "@playwright/test";
import { toLithoAddress } from "../../../packages/sdk/src/address";

/**
 * The front page at /, and the app at /app.
 *
 * The app used to be served at the site root, so a stranger, a store reviewer or a journalist
 * arriving at lithovault.ai got an empty vault list behind a Connect wallet button and no
 * statement anywhere of what the product is. For a self-custodial wallet that is a trust problem
 * before it is a marketing one.
 *
 * Two properties matter enough to hold here. The split itself — / is the page, /app is the app, in
 * preview exactly as nginx.conf serves it in production — and that the page renders with NO
 * JavaScript, because the people it exists for include a reviewer with scripts off and a crawler.
 */
test.describe("the front page", () => {
  test("/ is the front page, not the app", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveTitle(/multi-signature vaults on Lithosphere/i);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Many signers.");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("One vault.");
    // The app's root element must not be here: that is what tells the two pages apart.
    await expect(page.locator("#root")).toHaveCount(0);
  });

  test("/app is the app", async ({ page }) => {
    await page.goto("/app");
    await expect(page.locator("#root")).toHaveCount(1);
    await expect(page.getByTestId("privacy-link")).toBeVisible();
  });

  test("renders with JavaScript disabled", async ({ browser }) => {
    // The whole point of a static front page. If it ever starts needing scripts, this fails rather
    // than the first reviewer who visits with them off.
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Many signers.");
    const body = page.locator("body");
    await expect(body).toContainText("holds no keys");
    await expect(body).toContainText("Lithosphere Mainnet");
    // The claims that matter are in the markup, not assembled at runtime.
    await expect(body).toContainText("There is no admin");
    await context.close();
  });

  test("offers the app, the guide and the policies", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator('a[href="/app"]').first()).toBeVisible();
    await expect(page.locator('a[href="/docs"]').first()).toBeVisible();
    await expect(page.locator('a[href="/privacy"]').first()).toBeVisible();
    await expect(page.locator('a[href="/terms"]').first()).toBeVisible();
  });

  test("the contract addresses are the ones the app uses, and each is checkable on the explorer", async ({ page }) => {
    await page.goto("/");
    // The factory the apps actually configure by default. A front page naming some other address
    // would be worse than naming none: it invites a reader to verify the wrong thing.
    const factory = "0xE9A9532a5d2504bA2C431ED7fEE3d29dcfe706a7";
    // Shown as litho1…, the only form Litho Vault and Thanos Wallet ever display (see AddressText
    // in packages/ui: "the 0x form is never shown; it is only ever an internal signing detail").
    // The front page has to keep that rule or it contradicts the app it is the front page of.
    await expect(page.locator("body")).toContainText(toLithoAddress(factory));
    // Linked by the litho1 form too: lithoscan.ai resolves it (checked against a known-bad address,
    // which answers "Address Not Found", so a 200 on its SPA shell is not what this rests on), and
    // the explorer's own page labels the contract litho1… even when reached by the 0x URL.
    await expect(page.locator(`a[href="https://lithoscan.ai/address/${toLithoAddress(factory)}"]`)).toHaveCount(1);
    // Every address shown is a link, not just the first.
    const codes = await page.locator(".facts code").count();
    const links = await page.locator('.facts a[href^="https://lithoscan.ai/address/"]').count();
    expect(links).toBe(codes);

    // No raw 0x address is displayed anywhere on the page — the same rule flows.spec.ts holds the
    // app to. The hrefs carry 0x, which is why this reads the rendered text rather than the HTML.
    const shown = await page.locator("body").innerText();
    expect(shown).not.toMatch(/0x[a-fA-F0-9]{40}/);

    // What is shown and what is linked are the same address, so a reader following the link checks
    // the contract the page actually names.
    for (const row of await page.locator(".facts tr").all()) {
      const code = row.locator("code");
      if ((await code.count()) === 0) continue;
      const href = (await row.locator("a").first().getAttribute("href"))!;
      const linked = href.split("/address/")[1]!;
      expect(linked).toMatch(/^litho1[a-z0-9]+$/);
      expect(await code.innerText()).toBe(linked);
    }
  });

  test("the hero illustration shows the product, not a portfolio", async ({ page }) => {
    await page.goto("/");
    // The phone is drawn in HTML because the real screens need a connected wallet and a funded
    // vault. Its coin mark is the one the app bundles: a wrong path would leave a blank box
    // rather than fail anything, so it is checked for having actually decoded.
    const coin = page.locator(".scr-coin");
    await expect(coin).toHaveCount(1);
    expect(await coin.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);

    // Litho Vault holds assets for people who already own them; it is not a portfolio tracker and
    // it makes nobody money. A mock screen carrying fiat balances or a daily return would promise
    // something the product does not do, which is why this illustration carries neither.
    const hero = await page.locator(".hero").innerText();
    expect(hero).not.toMatch(/\$\s?\d/);
    expect(hero).not.toMatch(/[+\u2212-]\d+(\.\d+)?\s?%/);
  });

  test("claims a platform is available only where it actually is", async ({ page }) => {
    await page.goto("/");
    // The rule, rather than a headcount, so publishing the next platform does not need this test
    // rewritten -- only the card: a platform may claim "Available now" ONLY if it links somewhere a
    // reader can actually get it, and anything not published must say so and link nowhere, because a
    // link on those cards would read as a download. Desktop and mobile come out of every release as
    // CI artifacts (platform-builds.yml uploads them with upload-artifact and attaches nothing to a
    // release), so there is no page to point at. Saying otherwise on the front page of a custody
    // product would be a promise the project cannot keep.
    await expect(page.locator(".plat")).toHaveCount(4);
    for (const card of await page.locator(".plat").all()) {
      const name = await card.locator("h3").innerText();
      const live = (await card.locator(".tag-live").count()) === 1;
      const link = card.locator("a");
      if (live) {
        expect(await card.locator(".tag").innerText(), name).toMatch(/available now/i);
        await expect(link, name).toHaveCount(1);
        // Either this site's own app, or a real store page -- never an empty or placeholder href.
        expect(await link.getAttribute("href"), name).toMatch(/^(\/app$|https:\/\/)/);
      } else {
        expect(await card.locator(".tag").innerText(), name).toMatch(/not yet published/i);
        await expect(link, name).toHaveCount(0);
      }
    }

    // The two that are published today, named explicitly: a card silently flipping to "Available
    // now" is exactly the mistake the rule above cannot catch on its own.
    await expect(page.locator(".plat-live h3")).toHaveText(["Web app", "Browser extension"]);
    await expect(page.locator(".plat-live").first().locator("a")).toHaveAttribute("href", "/app");
    await expect(page.locator(".plat-live").nth(1).locator("a")).toHaveAttribute(
      "href",
      "https://chromewebstore.google.com/detail/litho-vault/jhmjfcnhbinigoigdnfojgofbanckcmn",
    );

    // Each card's glyph, at the size the stylesheet gives it. Asserting only that it rendered is
    // what let a 207px icon through once: with the sizing rules missing the SVG still draws, just
    // ten times too big.
    await expect(page.locator(".plat .plat-icon svg")).toHaveCount(4);
    for (const box of await page.locator(".plat .plat-icon svg").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width))) {
      expect(box).toBeGreaterThan(14);
      expect(box).toBeLessThan(28);
    }

    await expect(page.locator(".plat:not(.plat-live)")).toHaveCount(2);
  });

  test("the page's own stylesheet and script are content-hashed", async ({ page }) => {
    await page.goto("/");
    // public/ is copied into the build verbatim, so these were served from fixed paths while the
    // HTML referencing them is sent no-cache. A returning visitor then paired new markup with
    // whatever stylesheet their browser still held: when the platform cards gained icons, anyone
    // who had loaded the site in the previous four hours saw them at 207px, because the rules
    // sizing them lived in a stylesheet that was not refetched. A hashed name makes a changed
    // file a different URL, which no cache can get wrong.
    const css = await page.locator('link[rel="stylesheet"]').first().getAttribute("href");
    expect(css).toMatch(/^\/home\.[a-f0-9]{8}\.css$/);
    const js = await page.locator("script[src]").first().getAttribute("src");
    expect(js).toMatch(/^\/home-redirect\.[a-f0-9]{8}\.js$/);
  });

  test("does not call the contracts audited, because they are not", async ({ page }) => {
    // The security review is accepted-with-conditions and still open. Overclaiming on the front
    // page of a custody product is the kind of thing that ages badly, so it is held here.
    await page.goto("/");
    const text = (await page.locator("body").innerText()).toLowerCase();
    expect(text).toContain("reviewed by autha");
    expect(text).not.toMatch(/\baudited\b/);
  });

  test("ships the same strict Content Security Policy as the app", async ({ page }) => {
    const response = await page.goto("/");
    const csp = response!.headers()["content-security-policy"]!;
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
  });

  test("an old bookmark of the hash-routed app still reaches it", async ({ page }) => {
    // lithovault.ai/#/create was a real URL for the app's whole life. A hash never reaches the
    // server, so only the page itself can forward it (public/home-redirect.js).
    await page.goto("/#/create");
    await page.waitForURL(/\/app#\/create$/, { timeout: 10_000 });
    await expect(page.locator("#root")).toHaveCount(1);
  });

  test("leaves the page's own anchors alone", async ({ page }) => {
    // #verify is this page's own section, not an app route: forwarding it would break the nav.
    await page.goto("/#verify");
    await page.waitForTimeout(500);
    expect(new URL(page.url()).pathname).toBe("/");
    await expect(page.locator("#verify")).toBeVisible();
  });
});
