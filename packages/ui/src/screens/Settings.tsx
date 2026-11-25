import { displayAccount, isAnyAddress } from "@litho-vault/sdk";
import { Interface } from "ethers";
import { Fragment, useState } from "react";
import {
  FX_CURRENCIES,
  applyDisplayCurrency,
  parseAbi,
  priceBasis,
  sanitizeUserData,
  useApp,
  useDisplayCurrency,
  type UserData,
} from "@litho-vault/app-core";
import { AddressInput, AddressText, Badge, Button, Card, CoinIcon, Empty, ErrorText, Field, Select, TextInput } from "../components/common";
import { ThemeToggle } from "../components/ThemeToggle";

export function Settings() {
  const { config, userData, updateUserData, session } = useApp();
  const [contactAddress, setContactAddress] = useState("");
  const [contactLabel, setContactLabel] = useState("");
  const [abiAddress, setAbiAddress] = useState("");
  const [abiText, setAbiText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [importText, setImportText] = useState("");
  // Imported contacts and ABIs become trusted (no unknown-contract warning), so an import is
  // previewed and confirmed, never applied straight from pasted text.
  const [pending, setPending] = useState<UserData | null>(null);
  const currency = useDisplayCurrency();
  // What a pick ACTUALLY resolved to. applyDisplayCurrency falls back to USD when a live rate
  // cannot be fetched rather than converting at a guess, so when the pick does not stick we say
  // so: silently reverting the picker reads as a bug.
  const [fxNote, setFxNote] = useState<string | null>(null);
  const c = config.chain.contracts ?? {};
  const systemContracts: [string, string | undefined][] = [
    ["Vault factory", c.factory],
    ["AI Transaction Guard", c.aiGuard],
    ["Recovery Guard", c.recoveryGuard],
    ...(c.freezeGuard ? [["Emergency Freeze Guard", c.freezeGuard] as [string, string]] : []),
  ];

  return (
    <div className="stack">
      <Card title="Appearance">
        <div className="field">
          <span className="field-label" id="theme-label">Theme</span>
          <ThemeToggle labelledBy="theme-label" />
          <span className="field-hint">
            Saved on this device only, never in the vault or on the chain. “System” follows your operating system's
            light or dark setting.
          </span>
        </div>
        <div className="field">
          <span className="field-label" id="currency-label">Currency</span>
          {/* The app's own Select, not a native one: Radix-based kits (and so shadcn/ui) position
              their menus with injected inline styles, which this app's `style-src 'self'` CSP
              refuses. This was the last native dropdown left in the app. */}
          <Select
            ariaLabel="Currency"
            testId="currency-select"
            value={currency}
            options={FX_CURRENCIES.map((code) => ({ value: code, label: code }))}
            onChange={(pick) => {
              void applyDisplayCurrency(pick).then((actual) => {
                setFxNote(actual === pick ? null : `Couldn't fetch live ${pick} rates — showing USD.`);
              });
            }}
          />
          <span className="field-hint" data-testid="currency-hint">
            {fxNote ?? priceBasis()}
          </span>
        </div>
      </Card>
      <Card title="Network">
        <dl className="kv">
          <dt>Network</dt>
          <dd data-testid="network-name">
            {config.chain.name} (chain {config.chain.id})
          </dd>
          <dt>RPC endpoint</dt>
          <dd className="mono">{config.chain.rpcUrl}</dd>
          {systemContracts.map(([label, address]) => (
            <Fragment key={label}>
              <dt>{label}</dt>
              <dd data-testid={`contract-${label}`}>{address ? <AddressText address={address} full /> : <span className="muted">Not deployed yet</span>}</dd>
            </Fragment>
          ))}
          <dt>Indexer</dt>
          <dd>{config.indexerUrl ? new URL(config.indexerUrl, window.location.href).href : "Not configured (history is read from the chain)"}</dd>
          <dt>Wallet</dt>
          <dd>
            {session?.address ? (
              <>
                {session.name} <AddressText address={session.address} full />
              </>
            ) : session ? (
              session.name
            ) : (
              "Not connected"
            )}
          </dd>
        </dl>
      </Card>

      <KnownList />

      <Card title="Address book">
        <p className="field-hint">Contracts and people you trust. Calls to contracts in your address book are not flagged as unknown.</p>
        <ul className="plain">
          {userData.contacts.map((ct) => (
            <li key={ct.address}>
              <strong>{ct.label}</strong> <AddressText address={ct.address} />{" "}
              <Button kind="ghost" onClick={() => void updateUserData((d) => ({ ...d, contacts: d.contacts.filter((x) => x.address !== ct.address) }))}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
        <div className="grid-2">
          <Field label="Address">
            <AddressInput value={contactAddress} onChange={setContactAddress} testId="contact-address" />
          </Field>
          <Field label="Label">
            <TextInput value={contactLabel} onChange={setContactLabel} testId="contact-label" />
          </Field>
        </div>
        <Button
          disabled={!isAnyAddress(contactAddress) || !contactLabel.trim()}
          onClick={() => {
            void updateUserData((d) => ({ ...d, contacts: [...d.contacts.filter((x) => x.address.toLowerCase() !== contactAddress.trim().toLowerCase()), { address: contactAddress.trim(), label: contactLabel.trim() }] }));
            setContactAddress("");
            setContactLabel("");
          }}
          testId="add-contact"
        >
          Add
        </Button>
      </Card>

      <Card title="Contract ABIs">
        <p className="field-hint">Save a contract's ABI to decode its calls in reviews and to build calls to it.</p>
        <ul className="plain">
          {userData.abis.map((a) => (
            <li key={a.address}>
              <AddressText address={a.address} /> <span className="muted">{new Interface(a.abi).fragments.length} entries</span>{" "}
              <Button kind="ghost" onClick={() => void updateUserData((d) => ({ ...d, abis: d.abis.filter((x) => x.address !== a.address) }))}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
        <Field label="Contract">
          <AddressInput value={abiAddress} onChange={setAbiAddress} />
        </Field>
        <Field label="ABI (JSON, or one function signature per line)">
          <TextInput value={abiText} onChange={setAbiText} multiline mono />
        </Field>
        <Button
          disabled={!isAnyAddress(abiAddress) || !abiText.trim()}
          onClick={() => {
            setError(null);
            try {
              const iface = parseAbi(abiText);
              void updateUserData((d) => ({ ...d, abis: [...d.abis.filter((x) => x.address.toLowerCase() !== abiAddress.trim().toLowerCase()), { address: abiAddress.trim(), abi: iface.formatJson() }] }));
              setAbiAddress("");
              setAbiText("");
            } catch {
              setError("That is not a valid ABI");
            }
          }}
        >
          Save ABI
        </Button>
        <ErrorText error={error} />
      </Card>

      <Card title="Backup">
        <p className="field-hint">Your vault list, address book and ABIs are stored only on this device. Export them to move to another device.</p>
        <div className="actions">
          <Button
            onClick={() => {
              const url = URL.createObjectURL(new Blob([JSON.stringify(userData, null, 2)], { type: "application/json" }));
              const a = document.createElement("a");
              a.href = url;
              a.download = "litho-vault-backup.json";
              a.click();
              setTimeout(() => URL.revokeObjectURL(url), 1000);
            }}
          >
            Export
          </Button>
        </div>
        <Field label="Import (paste an export)">
          <TextInput value={importText} onChange={setImportText} multiline mono />
        </Field>
        {!pending && (
          <Button
            disabled={!importText.trim()}
            testId="import-preview"
            onClick={() => {
              setError(null);
              if (importText.length > 2_000_000) return setError("This file is too large to be an export");
              try {
                const incoming = sanitizeUserData(JSON.parse(importText));
                if (!incoming.vaults.length && !incoming.contacts.length && !incoming.abis.length) return setError("Nothing to import");
                setPending(incoming);
              } catch {
                setError("Not a valid export");
              }
            }}
          >
            Review import
          </Button>
        )}
        {pending && (
          <div className="stack-tight" data-testid="import-review">
            <div className="warning warning-danger">
              Contacts and contract ABIs you import are treated as trusted: calls to them no longer show the unknown-contract
              warning. Only import a file you exported yourself.
            </div>
            {pending.vaults.length > 0 && (
              <>
                <h3>Vaults ({pending.vaults.length})</h3>
                <ul className="plain">
                  {pending.vaults.map((v) => (
                    <li key={`${v.address}:${v.chainId}`}>
                      {v.name} <span className="mono muted small">{displayAccount(v.address)}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {pending.contacts.length > 0 && (
              <>
                <h3>Trusted contacts ({pending.contacts.length})</h3>
                <ul className="plain">
                  {pending.contacts.map((c) => (
                    <li key={c.address}>
                      {c.label} <span className="mono muted small">{displayAccount(c.address)}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {pending.abis.length > 0 && (
              <>
                <h3>Contract ABIs ({pending.abis.length})</h3>
                <ul className="plain">
                  {pending.abis.map((a) => (
                    <li key={a.address} className="mono small">
                      {displayAccount(a.address)}
                    </li>
                  ))}
                </ul>
              </>
            )}
            <div className="actions">
              <Button
                kind="primary"
                testId="import-confirm"
                onClick={() => {
                  const incoming = pending;
                  void updateUserData((d) => sanitizeUserData({
                    vaults: [...d.vaults, ...incoming.vaults],
                    contacts: [...d.contacts, ...incoming.contacts],
                    abis: [...d.abis, ...incoming.abis],
                  }));
                  setPending(null);
                  setImportText("");
                }}
              >
                Import these
              </Button>
              <Button kind="ghost" onClick={() => setPending(null)}>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}

const SOURCE: Record<string, string> = { system: "Litho Vault", ecosystem: "Lithosphere", configured: "This deployment" };

/** The contracts and tokens this build vouches for (additional scope #15). */
function KnownList() {
  const { config } = useApp();
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const all = [
    ...config.knownContracts.map((c) => ({ address: c.address, name: c.label, type: c.kind === "system" ? "System" : "Contract", from: SOURCE[c.source ?? "configured"], symbol: undefined as string | undefined })),
    ...config.knownTokens.map((t) => ({ address: t.address, name: t.name && t.name !== t.symbol ? `${t.symbol} · ${t.name}` : t.symbol, type: "Token", from: undefined, symbol: t.symbol })),
  ];
  const rows = all.filter((r) => !q || r.name.toLowerCase().includes(q) || r.address.toLowerCase().includes(q));
  return (
    <Card title={`Known contracts and tokens (${all.length})`} actions={<TextInput value={query} onChange={setQuery} placeholder="Search name or address" testId="known-search" />}>
      <p className="field-hint">
        Calls to these are shown by name and are not flagged as unknown. A token whose symbol copies one of these is flagged as a possible fake. Built-in list for{" "}
        {config.chain.name}: {config.ecosystemSource}.
      </p>
      {rows.length === 0 ? (
        <Empty>{q ? "Nothing matches." : "No known contracts on this network yet."}</Empty>
      ) : (
        <ul className="contact-list" data-testid="known-list">
          {rows.map((r) => (
            <li key={`${r.type}-${r.address}`} className="contact-row">
              <div className="contact-main">
                {r.symbol && <CoinIcon symbol={r.symbol} size={20} />} <strong>{r.name}</strong> <Badge tone={r.type === "Token" ? "info" : r.type === "System" ? "success" : "muted"}>{r.type}</Badge>
                {r.from && <span className="field-hint">{r.from}</span>}
                <AddressText address={r.address} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
