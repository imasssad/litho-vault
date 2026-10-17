import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { useApp } from "@litho-vault/app-core";
import { isAnyAddress, parseAddress, LithoVault, describeError } from "@litho-vault/sdk";
import { AddressField, Button, Card, ErrorText, Field, NotDeployedNotice, Screen, T, Warnings } from "../src/components/ui";

export default function Import() {
  const params = useLocalSearchParams<{ address?: string }>();
  const { readProvider, factory, updateUserData, config } = useApp();
  const [address, setAddress] = useState(params.address ?? "");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  // A vault the official factory did not create is only added after the user saw the warning.
  const [unofficial, setUnofficial] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const typed = isAnyAddress(address) ? parseAddress(address)! : null;
  const confirming = unofficial !== null && unofficial === typed;
  const changeAddress = (value: string) => {
    setAddress(value);
    setWarning(null);
    setUnofficial(null);
  };
  const add = async () => {
    setError(null);
    if (!typed) return setError("Enter the vault's address");
    const a = typed;
    setBusy(true);
    try {
      if (!(await new LithoVault(a, { provider: readProvider }).isVault())) return setError("This address is not a Litho Vault on this network");
      if (!confirming && factory && !(await factory.isAccount(a))) {
        setUnofficial(a);
        return setWarning("This vault was not created by this network's official factory. Its code may differ from the audited vault; only add it if you know where it came from.");
      }
      await updateUserData((d) => ({ ...d, vaults: [...d.vaults, { address: a, name: name || "Vault", chainId: config.chain.id, addedAt: Date.now() }] }));
      router.replace(`/vault/${a}`);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Screen>
      {!factory && <NotDeployedNotice />}
      <Card title="Import or watch a vault">
        <T muted>If you are a signer you can act on it; otherwise it is watch-only.</T>
        <AddressField label="Vault address" value={address} onChangeText={changeAddress} />
        <Field label="Name (only on this device)" value={name} onChangeText={setName} />
        {warning && <Warnings warnings={[{ code: "unofficial-vault", level: "warning", message: warning }]} />}
        <Button title={confirming ? "Add anyway" : "Add vault"} kind={confirming ? "danger" : "primary"} disabled={busy} onPress={() => void add()} />
        <ErrorText error={error} />
      </Card>
    </Screen>
  );
}
