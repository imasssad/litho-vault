import { BrowserWindow, Menu, app, net, protocol, session, shell } from "electron";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isAllowedExternalUrl, resolveAppPath } from "./security";

declare const __APP_CSP__: string;

/**
 * Electron security baseline (https://www.electronjs.org/docs/latest/tutorial/security):
 * - the UI is served from a custom app:// scheme, not file://, with a strict CSP header;
 * - renderer: sandboxed, context-isolated, no Node integration, no preload, no webviews;
 * - navigation is locked to app://; new windows are refused, https links open in the browser;
 * - every permission request is denied except writing to the clipboard (copy buttons).
 */
const SCHEME = "app";
const HOST = "bundle";
const DIST = path.join(__dirname, "..", "dist");

protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
// Sandbox every process. The only exception is an explicit --no-sandbox flag, which Linux CI
// containers need because they run as root without the setuid sandbox helper.
if (!process.argv.includes("--no-sandbox")) app.enableSandbox();

// A second launch hands over to the running instance and exits without creating a window.
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();

async function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 840,
    minWidth: 820,
    minHeight: 620,
    title: "Litho Vault",
    show: false,
    // macOS draws native vibrancy UNDER the window, which only shows through
    // where the page is translucent — the renderer opts in by setting
    // html[data-platform="darwin"], and packages/ui styles the shell against
    // it. The transparent backgroundColor is what lets the effect reach the
    // glass; on every other platform the window stays solid, because X11 and
    // Windows have no equivalent and a transparent background there is just a
    // hole. Thanos Wallet's desktop window is set up the same way.
    ...(process.platform === "darwin"
      ? { vibrancy: "under-window" as const, visualEffectState: "active" as const, backgroundColor: "#00000000" }
      : { backgroundColor: "#080809" }),
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  win.once("ready-to-show", () => win.show());
  // The window is "Litho Vault" and stays so: without this the renderer's
  // <title> replaces it on every load and navigation, so the taskbar entry
  // and the macOS window menu drift with whatever screen is open.
  win.on("page-title-updated", (event) => event.preventDefault());
  await win.loadURL(`${SCHEME}://${HOST}/index.html`);
  return win;
}

app.on("web-contents-created", (_event, contents) => {
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.on("will-navigate", (event, url) => {
    if (!url.startsWith(`${SCHEME}://${HOST}/`)) event.preventDefault();
  });
  contents.on("will-redirect", (event, url) => {
    if (!url.startsWith(`${SCHEME}://${HOST}/`)) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
});

app.on("second-instance", () => {
  const [win] = BrowserWindow.getAllWindows();
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

void app.whenReady().then(async () => {
  if (!primaryInstance) return;
  protocol.handle(SCHEME, async (request) => {
    const file = resolveAppPath(DIST, request.url, `${SCHEME}://${HOST}`);
    if (!file) return new Response("Not found", { status: 404 });
    const response = await net.fetch(pathToFileURL(file).toString());
    const headers = new Headers(response.headers);
    headers.set("Content-Security-Policy", __APP_CSP__);
    headers.set("X-Content-Type-Options", "nosniff");
    return new Response(response.body, { status: response.status, headers });
  });

  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === "clipboard-sanitized-write"));
  ses.setPermissionCheckHandler((_wc, permission) => permission === "clipboard-sanitized-write");
  ses.setDevicePermissionHandler(() => false);

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
      { role: "editMenu" },
      { role: "viewMenu" },
      { role: "windowMenu" },
    ]),
  );

  const open = () =>
    createWindow().catch((error: unknown) => {
      // Never leave a hidden window behind: report and exit.
      console.error("Failed to load the app:", error);
      app.exit(1);
    });
  await open();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void open();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
