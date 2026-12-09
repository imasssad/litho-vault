import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { configFromEnv } from "@litho-vault/app-core";
import { LithoVaultApp } from "@litho-vault/ui";
import "@litho-vault/ui/styles.css";
import "./extension.css";
import { chromeStore } from "./storage";
import { connectThanosTab } from "./thanos-bridge";
import { applySurface, canDock, dockToSidePanel, openFullView, surfaceOf } from "./layout";
import { resolveIndexerUrl } from "./indexer";

export function boot(view: "popup" | "app") {
  // Before the first paint, so the popup does not render at one size and
  // reflow to another once React has mounted.
  const surface = surfaceOf(view);
  applySurface(surface);

  const root = createRoot(document.getElementById("root")!);
  try {
    const env = import.meta.env as Record<string, string | undefined>;
    const config = configFromEnv(env, "VITE_");
    // The ONE fallback, identical to scripts/manifest.mjs's (Autha O-03: the two disagreed, so
    // a build without the variable bridged one origin and had host permission for another). An
    // origin Litho Vault operates, per the LVT-05 rule.
    const origin = env.VITE_THANOS_APP_ORIGIN?.trim() || "https://lithovault.ai";
    // Where the indexer lives, which is NOT necessarily the origin trusted to sign: the release
    // build signs through Thanos Wallet's app. Same ONE-fallback rule and same value as
    // scripts/manifest.mjs, for the same Autha O-03 reason.
    const siteOrigin = env.VITE_SITE_URL?.trim() || "https://lithovault.ai";
    root.render(
      <StrictMode>
        {/* The surface switcher. Shown only in the popup: the side panel and the
            full tab are both already persistent, so offering to "keep this open"
            there would do nothing. Chrome closes the popup on any outside click,
            which is what makes approving a proposal in it unpleasant — docking is
            the fix, so it leads. */}
        {surface === "popup" && (
          <div className="surface-bar">
            <span className="surface-bar-hint">This panel closes when you click away.</span>
            {canDock() && (
              <button type="button" className="btn btn-secondary btn-small" data-testid="dock-side-panel" onClick={dockToSidePanel}>
                Keep open ⇥
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-small" data-testid="open-full-view" onClick={openFullView}>
              Full view ↗
            </button>
          </div>
        )}
        <LithoVaultApp
          // A path-shaped indexer URL lives on the SITE origin, not on whichever origin signs:
          // an extension page has no origin of its own to resolve it against (src/indexer.ts).
          config={{ ...config, indexerUrl: resolveIndexerUrl(config.indexerUrl, siteOrigin) }}
          store={chromeStore}
          platform={{
            name: "extension",
            injected: false,
            walletConnect: true,
            connectors: [
              {
                id: "thanos-tab",
                name: "Thanos Wallet",
                description: `Signs through Thanos Wallet in an open ${origin} tab.`,
                connect: (chain) => connectThanosTab(origin, chain),
              },
            ],
          }}
        />
      </StrictMode>,
    );
  } catch (error) {
    root.render(<p>Configuration error: {(error as Error).message}</p>);
  }
}
