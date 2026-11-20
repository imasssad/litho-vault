import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { configFromEnv } from "@litho-vault/app-core";
import { LithoVaultApp } from "@litho-vault/ui";
import "@litho-vault/ui/styles.css";
import "./extension.css";
import { chromeStore } from "./storage";
import { connectThanosTab } from "./thanos-bridge";

export function boot(view: "popup" | "app") {
  const root = createRoot(document.getElementById("root")!);
  try {
    const env = import.meta.env as Record<string, string | undefined>;
    const config = configFromEnv(env, "VITE_");
    // The ONE fallback, identical to scripts/manifest.mjs's (Autha O-03: the two disagreed, so
    // a build without the variable bridged one origin and had host permission for another). An
    // origin Litho Vault operates, per the LVT-05 rule.
    const origin = env.VITE_THANOS_APP_ORIGIN?.trim() || "https://lithovault.ai";
    root.render(
      <StrictMode>
        {view === "popup" && (
          <div className="open-full">
            <button type="button" className="btn btn-ghost btn-small" onClick={() => void chrome.tabs.create({ url: chrome.runtime.getURL("app.html") })}>
              Open full view ↗
            </button>
          </div>
        )}
        <LithoVaultApp
          config={config}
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
