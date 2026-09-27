import { getAddress, isAddress } from "ethers";
import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { useApp } from "@litho-vault/app-core";
import { LithoVault, describeError } from "@litho-vault/sdk";
import { AddressField, Button, Card, ErrorText, Field, Screen, T } from "../src/components/ui";

export default function Import() {
  const params = useLocalSearchParams<{ address?: string }>();
  const { readProvider, factory, updateUserData, config } = useApp();
  const [address, setAddress] = useState(params.address ?? "");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const add = async () => {
    setError(null);
    if (!isAddress(address.trim())) return setError("Enter the vault's address");
    const a = getAddress(address.trim());
    try {
      if (!(await new LithoVault(a, { provider: readProvider }).isVault())) return setError("This address is not a Litho Vault on this network");
      if (factory && !(await factory.isAccount(a))) setWarning("This vault was not created by this network's official factory.");
      await updateUserData((d) => ({ ...d, vaults: [...d.vaults, { address: a, name: name || "Vault", chainId: config.chain.id, addedAt: Date.now() }] }));
      router.replace(`/vault/${a}`);
    } catch (e) {
      setError(describeError(e));
    }
  };
  return (
    <Screen>
      <Card title="Import or watch a vault">
        <T muted>If you are a signer you can act on it; otherwise it is watch-only.</T>
        <AddressField label="Vault address" value={address} onChangeText={setAddress} />
        <Field label="Name (only on this device)" value={name} onChangeText={setName} />
        <Button title="Add vault" kind="primary" onPress={() => void add()} />
        <ErrorText error={error} />
        {warning && <T>{warning}</T>}
      </Card>
    </Screen>
  );
}
