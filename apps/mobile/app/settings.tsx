import { Interface } from "ethers";
import { useState } from "react";
import { View } from "react-native";
import { useApp } from "@litho-vault/app-core";
import { AddressField, AddressText, Button, Card, ErrorText, Field, KeyValue, T } from "../src/components/ui";
import { AppScreen } from "../src/components/tabbar";
import { displayAccount, isAnyAddress } from "@litho-vault/sdk";

export default function Settings() {
  const { config, userData, updateUserData, session } = useApp();
  const [contact, setContact] = useState("");
  const [label, setLabel] = useState("");
  const [abiAddress, setAbiAddress] = useState("");
  const [abi, setAbi] = useState("");
  const [error, setError] = useState<string | null>(null);
  const c = config.chain.contracts ?? {};
  return (
    <AppScreen>
      <Card title="Network">
        <KeyValue k="Network" v={`${config.chain.name} (chain ${config.chain.id})`} />
        <KeyValue k="RPC endpoint" v={config.chain.rpcUrl} />
        <KeyValue k="Vault factory" v={c.factory ? <AddressText address={c.factory} full /> : "Not deployed yet"} />
        <KeyValue k="AI Transaction Guard" v={c.aiGuard ? <AddressText address={c.aiGuard} full /> : "Not deployed yet"} />
        <KeyValue k="Recovery Guard" v={c.recoveryGuard ? <AddressText address={c.recoveryGuard} full /> : "Not deployed yet"} />
        <KeyValue k="Indexer" v={config.indexerUrl ?? "Not configured"} />
        <KeyValue k="Wallet" v={session ? `${session.name}${session.address ? `, ${displayAccount(session.address)}` : ""}` : "Not connected"} />
      </Card>
      <Card title={`Known contracts and tokens (${config.knownContracts.length + config.knownTokens.length})`}>
        <T muted>Shown by name and not flagged as unknown. Built-in list: {config.ecosystemSource}.</T>
        {config.knownContracts.map((k) => (
          <View key={`c-${k.address}`} style={{ gap: 2.5 }}>
            <T bold>{k.label}</T>
            <AddressText address={k.address} />
          </View>
        ))}
        {config.knownTokens.map((tk) => (
          <View key={`t-${tk.address}`} style={{ gap: 2.5 }}>
            <T bold>{tk.name && tk.name !== tk.symbol ? `${tk.symbol}, ${tk.name}` : tk.symbol}</T>
            <AddressText address={tk.address} />
          </View>
        ))}
      </Card>
      <Card title="Address book">
        <T muted>Calls to contracts in your address book are not flagged as unknown.</T>
        {userData.contacts.map((ct) => (
          <View key={ct.address} style={{ gap: 2.5 }}>
            <T bold>{ct.label}</T>
            <AddressText address={ct.address} />
            <Button title="Remove" onPress={() => void updateUserData((d) => ({ ...d, contacts: d.contacts.filter((x) => x.address !== ct.address) }))} />
          </View>
        ))}
        <AddressField label="Address" value={contact} onChangeText={setContact} />
        <Field label="Label" value={label} onChangeText={setLabel} />
        <Button
          title="Add"
          disabled={!isAnyAddress(contact) || !label.trim()}
          onPress={() => {
            void updateUserData((d) => ({ ...d, contacts: [...d.contacts, { address: contact.trim(), label: label.trim() }] }));
            setContact("");
            setLabel("");
          }}
        />
      </Card>
      <Card title="Contract ABIs">
        <AddressField label="Contract" value={abiAddress} onChangeText={setAbiAddress} />
        <Field label="ABI (JSON)" value={abi} onChangeText={setAbi} multiline mono />
        <Button
          title="Save ABI"
          disabled={!isAnyAddress(abiAddress) || !abi.trim()}
          onPress={() => {
            setError(null);
            try {
              const json = new Interface(abi).formatJson();
              void updateUserData((d) => ({ ...d, abis: [...d.abis.filter((x) => x.address.toLowerCase() !== abiAddress.trim().toLowerCase()), { address: abiAddress.trim(), abi: json }] }));
              setAbi("");
            } catch {
              setError("That is not a valid ABI");
            }
          }}
        />
        <ErrorText error={error} />
        {userData.abis.map((a) => (
          <AddressText key={a.address} address={a.address} />
        ))}
      </Card>
    </AppScreen>
  );
}
