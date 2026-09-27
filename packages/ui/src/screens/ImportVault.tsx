import { getAddress, isAddress } from "ethers";
import { useState } from "react";
import { useApp } from "@litho-vault/app-core";
import { LithoVault, describeError } from "@litho-vault/sdk";
import { AddressInput, Button, Card, ErrorText, Field, TextInput } from "../components/common";
import { currentPath, navigate } from "../router";

export function ImportVault() {
  const { readProvider, factory, updateUserData, config } = useApp();
  const initial = new URLSearchParams(currentPath().split("?")[1] ?? "").get("address") ?? "";
  const [address, setAddress] = useState(initial);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const add = async () => {
    setError(null);
    setWarning(null);
    if (!isAddress(address.trim())) return setError("Enter the vault's address");
    const a = getAddress(address.trim());
    setBusy(true);
    try {
      const vault = new LithoVault(a, { provider: readProvider });
      if (!(await vault.isVault())) return setError("This address is not a Litho Vault on this network");
      if (factory && !(await factory.isAccount(a))) {
        setWarning("This vault was not created by this network's official factory. Its code may differ; only continue if you know where it came from.");
      }
      await updateUserData((d) => ({ ...d, vaults: [...d.vaults, { address: a, name: name || "Vault", chainId: config.chain.id, addedAt: Date.now() }] }));
      navigate(`/v/${a}`);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="Import or watch a vault">
      <p className="field-hint">Add any Litho Vault by its address. If you are a signer, you can act on it; otherwise it is watch-only.</p>
      <Field label="Vault address">
        <AddressInput value={address} onChange={setAddress} testId="import-address" />
      </Field>
      <Field label="Name (only stored on this device)">
        <TextInput value={name} onChange={setName} testId="import-name" />
      </Field>
      <div className="actions">
        <Button kind="primary" onClick={() => void add()} disabled={busy} testId="import-submit">
          Add vault
        </Button>
      </div>
      <ErrorText error={error} />
      {warning && <p className="warning warning-warning">{warning}</p>}
    </Card>
  );
}
