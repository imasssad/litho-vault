import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { useState } from "react";
import { saveLastWallet, useApp, watchOnlySession } from "@litho-vault/app-core";
import { describeError } from "@litho-vault/sdk";
import { Button, Card, ErrorText, Loading, Screen, T } from "../src/components/ui";
import { pairWallet } from "../src/wallet";

export default function Connect() {
  const { config, setSession, store, notify } = useApp();
  const [uri, setUri] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Screen>
      <Card title="Thanos Wallet or any WalletConnect wallet">
        <T muted>
          Opens your wallet app to approve the connection for {config.chain.name}. Hardware wallets work through wallet apps that support them.
        </T>
        <Button
          title="Connect"
          kind="primary"
          disabled={busy || !config.walletConnectProjectId}
          onPress={async () => {
            setBusy(true);
            setError(null);
            try {
              const session = await pairWallet(config, setUri);
              setSession(session);
              await saveLastWallet(store, { kind: "walletconnect" });
              notify({ level: "success", message: `Connected ${session.name}` });
              router.back();
            } catch (e) {
              setError(describeError(e));
            } finally {
              setBusy(false);
            }
          }}
        />
        {!config.walletConnectProjectId && <T muted>WalletConnect is not configured for this build.</T>}
        {busy && <Loading what="Waiting for the wallet" />}
        {uri && <Button title="Copy pairing link (for a wallet on another device)" onPress={() => void Clipboard.setStringAsync(uri)} />}
        <ErrorText error={error} />
      </Card>
      <Card title="Watch only">
        <T muted>View vaults without a wallet. Nothing can be signed.</T>
        <Button
          title="Continue watch-only"
          onPress={() => {
            setSession(watchOnlySession());
            router.back();
          }}
        />
      </Card>
    </Screen>
  );
}
