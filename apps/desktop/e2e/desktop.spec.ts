import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "..");

// Smoke test of the built app (npm run build): it starts, renders the UI from app:// under the
// CSP, and cannot be navigated or opened to other origins.
test("the desktop app starts with the security baseline in place", async () => {
  const args = [appDir];
  // Linux CI containers lack the setuid sandbox helper; run under xvfb-run there.
  if (process.platform === "linux") args.unshift("--no-sandbox", "--disable-gpu");
  // A launch failure reports Electron's own output instead of hanging until the test timeout.
  const app = await electron.launch({ args, env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1" }, timeout: 60_000 });
  app.process().stderr?.on("data", (d: Buffer) => process.stderr.write(`[electron] ${d}`));
  const page = await app.firstWindow();
  await expect(page.locator(".brand")).toContainText("Thanos MultiSig");
  expect(page.url()).toBe("app://bundle/index.html");

  const prefs = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!;
    const p = (win.webContents as unknown as { getLastWebPreferences(): Record<string, unknown> }).getLastWebPreferences();
    return { sandbox: p.sandbox, contextIsolation: p.contextIsolation, nodeIntegration: p.nodeIntegration, webviewTag: p.webviewTag };
  });
  expect(prefs).toEqual({ sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false });

  // No Node.js in the renderer.
  expect(await page.evaluate(() => typeof (globalThis as { require?: unknown }).require)).toBe("undefined");
  // Inline scripts are blocked by the CSP.
  const inline = await page.evaluate(() => {
    const s = document.createElement("script");
    s.textContent = "window.__inline = 1";
    document.body.appendChild(s);
    return (window as { __inline?: number }).__inline ?? null;
  });
  expect(inline).toBeNull();
  // Navigation away from app:// is refused; window.open is denied.
  await page.evaluate(() => {
    window.location.href = "https://example.com/";
  });
  await page.waitForTimeout(500);
  expect(page.url()).toBe("app://bundle/index.html");
  expect(await page.evaluate(() => window.open("https://example.com/") === null)).toBe(true);
  expect(app.windows()).toHaveLength(1);
  await app.close();
});
