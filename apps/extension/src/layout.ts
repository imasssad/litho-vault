/**
 * The three surfaces this extension presents, all from ONE built bundle.
 *
 * Chrome gives an extension three places to put a UI, and they want different
 * geometry, not different code:
 *
 *   - the action POPUP: a panel hanging off the toolbar icon, which Chrome
 *     closes the moment the user clicks anywhere else;
 *   - the SIDE PANEL (Chrome 114+): docked to the window's edge, and it STAYS
 *     open while the user works in the page — the behaviour people mean when
 *     they ask for the wallet to "stick" (Thanos Wallet does the same, see its
 *     wxt.config.ts `side_panel`);
 *   - a full TAB, for the wide screens the vault tables were drawn for.
 *
 * Thanos reuses one popup.html for all three and switches on a query
 * parameter rather than adding an entrypoint per surface, because a second
 * entrypoint means a second copy of the entire UI in the zip. We do the same.
 * The parameter is turned into an attribute on <html> before React mounts, so
 * the FIRST paint is already the right shape — set it after mount and the
 * popup visibly reflows.
 */

export type Surface = "popup" | "sidepanel" | "expanded";

function param(name: string): boolean {
  try {
    return new URLSearchParams(window.location.search).get(name) === "1";
  } catch {
    // Reading location can throw before the document exists in some hosts.
    return false;
  }
}

/** Which surface this document is. `app.html` is always the expanded one. */
export function surfaceOf(view: "popup" | "app"): Surface {
  if (view === "app" || param("expanded")) return "expanded";
  if (param("sidepanel")) return "sidepanel";
  return "popup";
}

/**
 * Mark <html> so extension.css can pick the geometry. Called before mount.
 * Only one of the two attributes is ever set: plain popup is the default and
 * carries neither, so a stylesheet rule needs no :not() chains.
 */
export function applySurface(surface: Surface): void {
  try {
    const html = document.documentElement;
    if (surface === "expanded") html.dataset.expanded = "1";
    if (surface === "sidepanel") html.dataset.sidepanel = "1";
  } catch {
    /* pre-DOM; the stylesheet's default (popup) still applies */
  }
}

/** Open the vault in a full tab. */
export function openFullView(): void {
  try {
    void chrome.tabs.create({ url: chrome.runtime.getURL("app.html") });
  } catch {
    /* no tabs API (a test harness, or a browser without it) */
  }
}

/**
 * Dock into the browser's side panel, falling back to a full tab.
 *
 * Two constraints decide the shape of this function:
 *
 *  1. `sidePanel.open()` has to run INSIDE the click's own user-gesture
 *     window. Anything awaited first — including awaiting windows.getCurrent
 *     as a promise — can spend the gesture, and the call then rejects. So the
 *     window id comes from the CALLBACK form, and open() is called from
 *     within it while the gesture is still live.
 *  2. The API is Chrome-only and is not in @types/chrome at the version we
 *     pin, so it is reached through a narrow local cast rather than by
 *     widening the project's types. Firefox and Safari have no equivalent
 *     surface at all, which is why the fallback is a full tab and not an
 *     error message.
 */
export function dockToSidePanel(): void {
  const api = globalThis as unknown as {
    chrome?: {
      sidePanel?: { open: (options: { windowId: number }) => Promise<void> };
      windows?: { getCurrent: (callback: (window: { id?: number }) => void) => void };
    };
  };
  const sidePanel = api.chrome?.sidePanel;
  const windows = api.chrome?.windows;
  if (!sidePanel || !windows) {
    openFullView();
    return;
  }
  try {
    windows.getCurrent((window) => {
      if (window?.id == null) {
        openFullView();
        return;
      }
      void sidePanel.open({ windowId: window.id }).catch(() => openFullView());
    });
  } catch {
    openFullView();
  }
}

/** True where docking is actually available, so the button can be hidden. */
export function canDock(): boolean {
  const api = globalThis as unknown as { chrome?: { sidePanel?: unknown; windows?: unknown } };
  return Boolean(api.chrome?.sidePanel && api.chrome?.windows);
}
