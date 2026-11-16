import { useState } from "react";
import { useApp } from "@litho-vault/app-core";
import { isAnyAddress, parseAddress, LithoVault, creatingFactory, describeError } from "@litho-vault/sdk";
import { AddressInput, Button, Card, ErrorText, Field, NotDeployedNotice, TextInput } from "../components/common";
import { currentPath, navigate, vaultPath } from "../router";

export function ImportVault() {
  const { readProvider, factory, updateUserData, config } = useApp();
  const initial = new URLSearchParams(currentPath().split("?")[1] ?? "").get("address") ?? "";
  const [address, setAddress] = useState(initial);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  // A vault no factory of ours created is only added after the user saw the warning. "Ours" means
  // any version published for this chain, not just the current one: the contracts have no upgrade
  // path, so a vault made by an earlier release stays with the factory that made it.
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
      const vault = new LithoVault(a, { provider: readProvider });
      if (!(await vault.isVault())) return setError("This address is not a Litho Vault on this network");
      // The factory this app is configured with, then every other one published for the chain. The
      // configured one has to come first: a chain with no published deployment (a local chain, or
      // one configured by hand) has an empty history, and asking only the history would call every
      // vault there unknown.
      const ours = factory
        ? (await factory.isAccount(a)) || Boolean(await creatingFactory(a, config.chain.id, readProvider))
        : true;
      if (!confirming && factory && !ours) {
        setUnofficial(a);
        return setWarning(
          "This vault was not created by this network's official factory. Its code may differ from the audited vault; only add it if you know where it came from.",
        );
      }
      await updateUserData((d) => ({ ...d, vaults: [...d.vaults, { address: a, name: name || "Vault", chainId: config.chain.id, addedAt: Date.now() }] }));
      navigate(vaultPath(a));
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      {!factory && <NotDeployedNotice />}
      <Card title="Import or watch a vault">
        <p className="field-hint">Add any Litho Vault by its address. If you are a signer, you can act on it; otherwise it is watch-only.</p>
        <Field label="Vault address">
          <AddressInput value={address} onChange={changeAddress} testId="import-address" />
        </Field>
        <Field label="Name (only stored on this device)">
          <TextInput value={name} onChange={setName} testId="import-name" />
        </Field>
        {warning && <p className="warning warning-warning">{warning}</p>}
        <div className="actions">
          <Button kind={confirming ? "danger" : "primary"} onClick={() => void add()} disabled={busy} testId="import-submit">
            {confirming ? "Add anyway" : "Add vault"}
          </Button>
        </div>
        <ErrorText error={error} />
      </Card>
    </div>
  );
}
