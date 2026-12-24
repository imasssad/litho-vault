import { useState } from "react";
import { View } from "react-native";
import { useApp, type Contact } from "@litho-vault/app-core";
import { AddressField, AddressText, Badge, Button, Card, Choice, ErrorText, Field, Row, T } from "../src/components/ui";
import { AppScreen } from "../src/components/tabbar";
import { isAnyAddress, parseAddress } from "@litho-vault/sdk";

/** Saved contacts and labels (additional scope #14), the same data as the web app's address book. */
export default function Contacts() {
  const { userData, updateUserData } = useApp();
  const [query, setQuery] = useState("");
  const [address, setAddress] = useState("");
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<"person" | "contract">("person");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const q = query.trim().toLowerCase();
  const contacts = userData.contacts
    .filter((c) => !q || c.label.toLowerCase().includes(q) || c.address.toLowerCase().includes(q) || (c.note ?? "").toLowerCase().includes(q))
    .sort((a, b) => a.label.localeCompare(b.label));

  const save = () => {
    const a = address.trim();
    if (!isAnyAddress(a)) return setError("Enter a valid address");
    if (!label.trim()) return setError("Give the contact a name");
    const entry: Contact = { address: parseAddress(a)!, label: label.trim(), kind, ...(note.trim() ? { note: note.trim() } : {}) };
    void updateUserData((d) => ({ ...d, contacts: [...d.contacts.filter((c) => c.address.toLowerCase() !== entry.address.toLowerCase()), entry] }));
    setAddress("");
    setLabel("");
    setNote("");
    setError(null);
  };

  return (
    <AppScreen>
      <Card title="Add a contact">
        <T muted style={{ fontSize: 16.3 }}>Names replace addresses in reviews, history and approvals. Contracts here are not flagged as unknown, so add only contracts you trust.</T>
        <AddressField label="Address" value={address} onChangeText={setAddress} />
        <Field label="Name" value={label} onChangeText={setLabel} placeholder="e.g. Payroll wallet" />
        <Choice options={[{ value: "person", label: "Person" }, { value: "contract", label: "Contract" }]} value={kind} onChange={(v) => setKind(v as "person" | "contract")} />
        <Field label="Note (optional)" value={note} onChangeText={setNote} />
        <Button title="Save contact" kind="primary" onPress={save} />
        <ErrorText error={error} />
      </Card>
      <Card title={`Contacts (${userData.contacts.length})`}>
        <Field label="Search" value={query} onChangeText={setQuery} placeholder="Name, address or note" />
        {contacts.length === 0 && <T muted>{q ? "No contact matches." : "No contacts yet."}</T>}
        {contacts.map((c) => (
          <View key={c.address} style={{ gap: 5, paddingVertical: 7.5 }}>
            <Row>
              <T bold>{c.label}</T>
              <Badge tone={c.kind === "person" ? "info" : "muted"}>{c.kind === "person" ? "Person" : "Contract"}</Badge>
            </Row>
            <AddressText address={c.address} />
            {c.note ? <T muted style={{ fontSize: 16.3 }}>{c.note}</T> : null}
            <Button title="Remove" onPress={() => void updateUserData((d) => ({ ...d, contacts: d.contacts.filter((x) => x.address !== c.address) }))} />
          </View>
        ))}
      </Card>
    </AppScreen>
  );
}
