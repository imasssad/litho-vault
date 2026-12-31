import { QRCodeSVG } from "qrcode.react";
import { useEffect, useRef, useState } from "react";
import {
  connectInjected,
  isMobileBrowser,
  mobilePlatform,
  isThanosWalletName,
  reconnectInjected,
  loadLastWallet,
  requireThanosPeer,
  saveLastWallet,
  thanosAppLink,
  thanosAppStore,
  useApp,
  watchOnlySession,
  type WalletSession,
} from "@litho-vault/app-core";
import { describeError } from "@litho-vault/sdk";
import { discoverWallets, isThanosWallet, walletScriptBlocked, watchWallets, type DiscoveredWallet } from "@litho-vault/sdk/browser";
import { createSignClient, restoreSession, startPairing, type SignClientLike, type WalletConnectProvider } from "@litho-vault/walletconnect";
import { Button, CopyButton, ErrorText, Modal, UI_SCALE } from "../components/common";
import type { PlatformOptions } from "../platform";

let signClient: Promise<SignClientLike> | null = null;

/** The dApp identity wallets show. The client is shared, so a reconnect must announce the same origin. */
function walletConnectMetadata(appName: string) {
  const url = window.location.origin.startsWith("http") ? window.location.origin : "https://thanos.fi";
  const icons = window.location.origin.startsWith("https://") ? [`${window.location.origin}/icon-192.png`] : [];
  return { name: appName, description: "Multi-signature vaults on Lithosphere", url, icons };
}

/** A phone or tablet: no extension, so the Thanos Wallet app is the wallet. */
export const onPhone = () => typeof navigator !== "undefined" && isMobileBrowser(navigator.userAgent, navigator.maxTouchPoints);

/**
 * Which store this visitor can install the app from. Naming both ("iOS and Android") left the
 * reader to work out which half was theirs, and neither half was a link at all: the text said
 * "at thanos.fi" and stopped there. Detect the platform and link the one store that can serve it.
 */
const visitorStore = () =>
  thanosAppStore(typeof navigator === "undefined" ? "other" : mobilePlatform(navigator.userAgent, navigator.maxTouchPoints));

/** Opens the Thanos Wallet app (to pair with `pairingUri`, or to approve a pending request). */
function openThanosApp(pairingUri?: string) {
  window.location.href = thanosAppLink(pairingUri);
}

function wcSession(provider: WalletConnectProvider): WalletSession {
  // On a phone the wallet is another app: bring it up whenever it has something to approve.
  if (onPhone()) provider.onWalletRequest = () => openThanosApp();
  return {
    kind: "walletconnect",
    name: `${provider.wallet.name} (WalletConnect)`,
    icon: null,
    address: provider.account,
    provider,
    flags: [],
    disconnect: () => provider.disconnect(),
  };
}

export function ConnectDialog({ platform, onClose }: { platform: PlatformOptions; onClose: () => void }) {
  const { config, setSession, notify, store } = useApp();
  const [wallets, setWallets] = useState<DiscoveredWallet[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [wcUri, setWcUri] = useState<string | null>(null);
  const cancelled = useRef(false);
  const phone = onPhone();
  const appStore = visitorStore();

  // On a phone, pairing opens the Thanos Wallet app at once (the QR code is for another device).
  useEffect(() => {
    if (wcUri && phone) openThanosApp(wcUri);
  }, [wcUri, phone]);

  useEffect(() => {
    cancelled.current = false;
    // Every wallet the browser announces is offered. Thanos Wallet is listed first because it is
    // the one that knows Lithosphere already; the rest are ordered by name so the list does not
    // reshuffle as extensions announce themselves at different moments. Nothing is filtered out:
    // what protects the choice is the warnings on each entry (duplicate rdns, a name that does not
    // match the identifier, hidden characters), not a shorter list.
    const stop = platform.injected
      ? watchWallets((w) => {
          if (cancelled.current) return;
          setWallets(
            [...w].sort((a, b) => {
              const rank = (x: typeof a) => (isThanosWallet(x) ? 0 : 1);
              return rank(a) - rank(b) || a.info.name.localeCompare(b.info.name);
            }),
          );
        })
      : undefined;
    return () => {
      cancelled.current = true;
      stop?.();
    };
  }, [platform.injected]);

  const finish = (session: WalletSession, rdns?: string) => {
    setSession(session);
    void saveLastWallet(store, session.kind === "walletconnect" ? { kind: "walletconnect" } : rdns ? { kind: "injected", rdns } : null);
    notify({ level: "success", message: `Connected ${session.name}` });
    onClose();
  };

  const connectDiscovered = async (w: DiscoveredWallet) => {
    setBusy(w.info.name);
    setError(null);
    try {
      finish(await connectInjected(w.provider, { name: w.info.name, icon: w.info.icon, flags: w.flags }, config.chain), w.info.rdns);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(null);
    }
  };

  const connectWalletConnect = async () => {
    setBusy("WalletConnect");
    setError(null);
    try {
      signClient ??= createSignClient({
        projectId: config.walletConnectProjectId ?? "",
        metadata: walletConnectMetadata(config.appName),
      });
      const client = await signClient;
      const restored = restoreSession(client, config.chain);
      if (restored) return finish(wcSession(await requireThanosPeer(restored)));
      const pairing = await startPairing(client, config.chain);
      setWcUri(pairing.uri);
      const provider = await requireThanosPeer(await pairing.approved());
      if (!cancelled.current) finish(wcSession(provider));
    } catch (e) {
      signClient = null;
      setError(describeError(e));
    } finally {
      setBusy(null);
      setWcUri(null);
    }
  };

  const connectPlatform = async (id: string) => {
    const connector = platform.connectors?.find((c) => c.id === id);
    if (!connector) return;
    setBusy(connector.name);
    setError(null);
    try {
      finish(await connector.connect(config.chain));
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal title="Connect a wallet" onClose={onClose}>
      {wcUri ? (
        <div className="wc-pairing" data-testid="wc-pairing">
          {phone ? (
            <>
              <p>Approve the connection to {config.chain.name} in the Thanos Wallet app.</p>
              <a className="btn btn-primary" href={thanosAppLink(wcUri)} data-testid="open-thanos-app">
                Open Thanos Wallet
              </a>
              <p className="field-hint">
                Don't have it?{" "}
                <a href={appStore.href} target="_blank" rel="noreferrer noopener" data-testid="get-thanos-app">
                  {appStore.label}
                </a>
                . On another device, scan this code instead:
              </p>
            </>
          ) : (
            <p>Scan with Thanos Wallet, then approve {config.chain.name}.</p>
          )}
          <div className="qr">
            <QRCodeSVG value={wcUri} size={Math.round((phone ? 160 : 220) * UI_SCALE)} includeMargin />
          </div>
          <CopyButton text={wcUri} label="Copy pairing link" />
        </div>
      ) : (
        <div className="connect-options">
          {platform.injected && (
            <>
              <h3>Browser wallet</h3>
              {wallets === null && <p className="muted">Looking for wallets…</p>}
              {wallets?.length === 0 && phone && (
                <p className="muted" data-testid="no-wallet-phone">
                  On a phone, Litho Vault connects to the Thanos Wallet app: tap <strong>Thanos Wallet app</strong> below and approve in the app. Don't have it?{" "}
                  <a href={appStore.href} target="_blank" rel="noreferrer noopener" data-testid="get-thanos-app-no-wallet">
                    {appStore.label}
                  </a>
                  .
                </p>
              )}
              {wallets?.length === 0 && !phone && (
                <div className="wallet-missing" data-testid="no-wallet">
                  <p className="muted">No wallet was found in this browser.</p>
                  {walletScriptBlocked() ? (
                    <p className="warning warning-danger">
                      This page's security policy blocked a script from a browser extension. Your wallet may inject itself in a way this page does not allow; update the
                      wallet, or connect with WalletConnect.
                    </p>
                  ) : (
                    <ul className="plain field-hint">
                      <li>Unlock the wallet, then reload this page (extensions installed after the page opened are not picked up).</li>
                      <li>Check the extension may read this site: extension menu → site access → on this site.</li>
                      <li>
                        Not installed? Get Thanos Wallet at{" "}
                        <a href="https://thanos.fi" target="_blank" rel="noreferrer noopener">
                          thanos.fi
                        </a>
                        {platform.walletConnect ? ", or connect the Thanos Wallet app below." : "."}
                      </li>
                    </ul>
                  )}
                </div>
              )}
              {(wallets?.length ?? 0) > 0 && (
                <p className="field-hint">
                  Any extension can claim to be any wallet, so check the warnings below before connecting. A wallet that does not know Lithosphere will be
                  asked to add it as soon as it connects.
                </p>
              )}
              <ul className="wallet-list">
                {wallets?.map((w) => (
                  <li key={w.info.uuid}>
                    <button type="button" className="wallet-option" onClick={() => void connectDiscovered(w)} disabled={busy !== null} data-testid={`wallet-${w.info.rdns}`}>
                      {/^data:image\//.test(w.info.icon) && <img src={w.info.icon} alt="" width={Math.round(28 * UI_SCALE)} height={Math.round(28 * UI_SCALE)} />}
                      <span>
                        <strong>{w.info.name}</strong>
                        <span className="muted mono"> {w.source ?? w.info.rdns}</span>
                      </span>
                    </button>
                    {(w.flags.length > 0 || (w.notices?.length ?? 0) > 0) && (
                      <ul className="warnings">
                        {w.flags.map((f) => (
                          <li key={f} className="warning warning-danger">
                            {f}
                          </li>
                        ))}
                        {w.notices?.map((n) => (
                          <li key={n} className="warning warning-warning">
                            {n}
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
          {platform.connectors?.map((c) => (
            <div key={c.id} className="connect-option">
              <Button onClick={() => void connectPlatform(c.id)} disabled={busy !== null} testId={`connector-${c.id}`}>
                {c.name}
              </Button>
              <span className="field-hint">{c.description}</span>
            </div>
          ))}
          {platform.walletConnect && (
            <div className="connect-option">
              <Button
                kind={phone ? "primary" : undefined}
                onClick={() => void connectWalletConnect()}
                disabled={busy !== null || !config.walletConnectProjectId}
                testId="connect-walletconnect"
              >
                Thanos Wallet app
              </Button>
              <span className="field-hint">
                {!config.walletConnectProjectId
                  ? "Not configured for this deployment."
                  : phone
                    ? "Opens the Thanos Wallet app on this phone to approve (WalletConnect)."
                    : "Scan with Thanos Wallet on your phone or desktop (WalletConnect)."}
              </span>
            </div>
          )}
          <div className="connect-option">
            <Button
              kind="ghost"
              onClick={() => {
                setSession(watchOnlySession());
                onClose();
              }}
            >
              Continue watch-only
            </Button>
            <span className="field-hint">View vaults without a wallet. Nothing can be signed.</span>
          </div>
          <p className="field-hint">
            Ledger or Trezor: available once Thanos Wallet offers its hardware accounts to websites. Until then, sign with a Thanos Wallet software account.
          </p>
        </div>
      )}
      {busy && <p className="muted">Waiting for {busy}…</p>}
      <ErrorText error={error} />
    </Modal>
  );
}

/** Reconnects silently to the wallet used last time (after a reload), without any prompt. */
export function useAutoReconnect(platform: PlatformOptions) {
  const { config, setSession, store, session } = useApp();
  const tried = useRef(false);
  useEffect(() => {
    if (tried.current || session) return;
    tried.current = true;
    void (async () => {
      const last = await loadLastWallet(store);
      if (!last) return;
      if (last.kind === "injected" && platform.injected) {
        const restored = await reconnectInjected(await discoverWallets(), last.rdns, config.chain);
        if (restored) setSession(restored);
      } else if (last.kind === "walletconnect" && platform.walletConnect && config.walletConnectProjectId) {
        try {
          signClient ??= createSignClient({ projectId: config.walletConnectProjectId, metadata: walletConnectMetadata(config.appName) });
          const restored = restoreSession(await signClient, config.chain);
          if (restored && isThanosWalletName(restored.wallet.name)) setSession(wcSession(restored));
        } catch {
          signClient = null;
        }
      }
    })();
  }, [config, platform, session, setSession, store]);
}
