import { isAnyAddress, parseAddress } from "@litho-vault/sdk";
import { useState } from "react";
import { useApp, type Contact } from "@litho-vault/app-core";
import { AddressInput, AddressText, Badge, Button, Card, Empty, ErrorText, Field, Select, TextInput } from "../components/common";

const KINDS = [
  { value: "person", label: "Person (wallet)" },
  { value: "contract", label: "Contract" },
] as const;

/** Saved contacts and labels (additional scope #14). Contacts are trusted labels in every review. */
export function AddressBook() {
  const { userData, updateUserData, config } = useApp();
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [address, setAddress] = useState("");
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<"person" | "contract">("person");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  const q = query.trim().toLowerCase();
  const contacts = userData.contacts
    .filter((c) => !q || c.label.toLowerCase().includes(q) || c.address.toLowerCase().includes(q) || (c.note ?? "").toLowerCase().includes(q))
    .sort((a, b) => a.label.localeCompare(b.label));
  const vaults = userData.vaults.filter((v) => v.chainId === config.chain.id);

  const reset = () => {
    setEditing(null);
    setAddress("");
    setLabel("");
    setKind("person");
    setNote("");
    setError(null);
  };

  const save = () => {
    const a = address.trim();
    if (!isAnyAddress(a)) return setError("Enter a valid address");
    if (!label.trim()) return setError("Give the contact a name");
    const entry: Contact = { address: parseAddress(a)!, label: label.trim(), kind, ...(note.trim() ? { note: note.trim() } : {}) };
    void updateUserData((d) => ({
      ...d,
      contacts: [...d.contacts.filter((c) => c.address.toLowerCase() !== entry.address.toLowerCase() && c.address.toLowerCase() !== (editing ?? "").toLowerCase()), entry],
    }));
    reset();
  };

  const edit = (c: Contact) => {
    setEditing(c.address);
    setAddress(c.address);
    setLabel(c.label);
    setKind(c.kind ?? "contract");
    setNote(c.note ?? "");
    setError(null);
  };

  return (
    <div className="stack">
      <Card title={editing ? "Edit contact" : "Add a contact"}>
        <p className="field-hint">
          Names you give here are shown instead of addresses everywhere: in reviews, history and approvals. Contracts in your address book are not flagged as
          unknown, so add only contracts you trust. Stored on this device; export them from Settings.
        </p>
        <div className="grid-2">
          <Field label="Address">
            <AddressInput value={address} onChange={setAddress} testId="book-address" />
          </Field>
          <Field label="Name">
            <TextInput value={label} onChange={setLabel} placeholder="e.g. Payroll wallet" testId="book-label" />
          </Field>
          <Field label="Type">
            <Select value={kind} options={[...KINDS]} onChange={(v) => setKind(v as "person" | "contract")} />
          </Field>
          <Field label="Note (optional)">
            <TextInput value={note} onChange={setNote} placeholder="Who or what this is" />
          </Field>
        </div>
        <div className="actions">
          <Button kind="primary" onClick={save} testId="book-save">
            {editing ? "Save changes" : "Add contact"}
          </Button>
          {editing && (
            <Button kind="ghost" onClick={reset}>
              Cancel
            </Button>
          )}
        </div>
        <ErrorText error={error} />
      </Card>

      <Card title={`Contacts (${userData.contacts.length})`} actions={<TextInput value={query} onChange={setQuery} placeholder="Search name, address or note" testId="book-search" />}>
        {contacts.length === 0 ? (
          <Empty>{q ? "No contact matches." : "No contacts yet."}</Empty>
        ) : (
          <ul className="contact-list" data-testid="book-list">
            {contacts.map((c) => (
              <li key={c.address} className="contact-row">
                <div className="contact-main">
                  <strong>{c.label}</strong> <Badge tone={c.kind === "person" ? "info" : "muted"}>{c.kind === "person" ? "Person" : "Contract"}</Badge>
                  <AddressText address={c.address} />
                  {c.note && <span className="field-hint">{c.note}</span>}
                </div>
                <Button kind="ghost" onClick={() => edit(c)}>
                  Edit
                </Button>
                <Button kind="ghost" onClick={() => void updateUserData((d) => ({ ...d, contacts: d.contacts.filter((x) => x.address !== c.address) }))}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {vaults.length > 0 && (
        <Card title="Your vaults">
          <p className="field-hint">Saved vaults are also offered when you pick an address.</p>
          <ul className="contact-list">
            {vaults.map((v) => (
              <li key={v.address} className="contact-row">
                <div className="contact-main">
                  <strong>{v.name}</strong> <Badge tone="info">Vault</Badge>
                  <AddressText address={v.address} />
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
