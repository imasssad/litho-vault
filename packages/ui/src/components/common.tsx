import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useApp } from "@litho-vault/app-core";
import {
  PROPOSAL_STATE_LABEL,
  ProposalState,
  SIGNER_TYPE_LABEL,
  displayAccount,
  explorerAddressUrl,
  explorerTxUrl,
  formatAmount,
  identiconPattern,
  isLithoAddress,
  parseAddress,
  shortAccount,
  shortEvmAddress,
  toLithoAddress,
  type SignerType,
  type Warning,
} from "@litho-vault/sdk";

export function Card({ title, actions, children, id }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; id?: string }) {
  return (
    <section className="card" id={id}>
      {(title || actions) && (
        <header className="card-header">
          {title && <h2>{title}</h2>}
          {actions && <div className="card-actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function Button({
  children,
  onClick,
  kind = "secondary",
  disabled,
  type = "button",
  testId,
  title,
}: {
  children: ReactNode;
  onClick?: () => void;
  kind?: "primary" | "secondary" | "danger" | "ghost";
  disabled?: boolean;
  type?: "button" | "submit";
  testId?: string;
  title?: string;
}) {
  return (
    <button type={type} className={`btn btn-${kind}`} onClick={onClick} disabled={disabled} data-testid={testId} title={title}>
      {children}
    </button>
  );
}

export function Field({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string | null; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && !error && <span className="field-hint">{hint}</span>}
      {error && <span className="field-error">{error}</span>}
    </label>
  );
}

export function TextInput(props: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  testId?: string;
  mono?: boolean;
  multiline?: boolean;
  disabled?: boolean;
}) {
  const common = {
    value: props.value,
    placeholder: props.placeholder,
    "data-testid": props.testId,
    className: props.mono ? "input mono" : "input",
    disabled: props.disabled,
    spellCheck: false,
    autoComplete: "off",
  };
  return props.multiline ? (
    <textarea {...common} rows={4} onChange={(e) => props.onChange(e.target.value)} />
  ) : (
    <input {...common} onChange={(e) => props.onChange(e.target.value)} />
  );
}

/**
 * Address input: takes litho1… or 0x… (the same address), shows the other form and the address-book
 * label as you type. Picks fill in litho1…. Consumers parse the value with `parseAddress`.
 */
export function AddressInput({
  value,
  onChange,
  placeholder,
  testId,
  picks = "book",
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  testId?: string;
  /** What the picker offers: the address book and saved vaults, or the tokens this app knows. */
  picks?: "book" | "tokens";
}) {
  const { registry, userData, config } = useApp();
  const v = value.trim();
  const parsed = parseAddress(v);
  const label = parsed ? registry.lookup(parsed)?.label : null;
  // The form the user did not type, so both are visible before anything is proposed.
  const other = parsed ? (isLithoAddress(v) ? parsed : toLithoAddress(parsed)) : null;
  // Picked rather than pasted: a recipient from the address book, a token from the known list.
  const book =
    picks === "tokens"
      ? config.knownTokens.map((t) => ({ address: displayAccount(t.address), label: t.name && t.name !== t.symbol ? `${t.symbol} (${t.name})` : t.symbol }))
      : [
          ...userData.contacts.map((c) => ({ address: displayAccount(c.address), label: c.label })),
          ...userData.vaults.filter((x) => x.chainId === config.chain.id).map((x) => ({ address: displayAccount(x.address), label: `${x.name} (vault)` })),
        ];
  return (
    <div className="address-input">
      <TextInput value={value} onChange={onChange} placeholder={placeholder ?? "litho1… or 0x…"} testId={testId} mono />
      {book.length > 0 && (
        <select
          className="input book-pick"
          value=""
          aria-label={picks === "tokens" ? "Pick a known token" : "Pick from the address book"}
          data-testid={testId ? `${testId}-book` : undefined}
          onChange={(e) => e.target.value && onChange(e.target.value)}
        >
          <option value="">{picks === "tokens" ? "Pick a known token…" : "Pick from the address book…"}</option>
          {book.map((b) => (
            <option key={b.address} value={b.address}>
              {b.label} · {shortAccount(b.address)}
            </option>
          ))}
        </select>
      )}
      {v && !parsed && <span className="field-error">Not a valid address</span>}
      {other && <span className="field-hint mono" data-testid={testId ? `${testId}-hint` : undefined}>{other}{label ? ` · ${label}` : ""}</span>}
    </div>
  );
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-ghost btn-small"
      // Icon-only buttons still need an accessible name.
      title={label.length <= 2 ? "Copy" : undefined}
      aria-label={label.length <= 2 ? "Copy" : undefined}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? "Copied" : label}
    </button>
  );
}

/** Sizes given in components are scaled like the stylesheet's (1.32x the Thanos base). */
export const UI_SCALE = 1.32;

/** The address's identicon (pattern from the SDK, identical on every platform). */
export function Identicon({ address, size = 20 }: { address: string; size?: number }) {
  const { fg, bg, cells } = identiconPattern(address);
  const px = Math.round(size * UI_SCALE);
  return (
    <svg className="identicon" width={px} height={px} viewBox="0 0 5 5" aria-hidden="true" shapeRendering="crispEdges">
      <rect width="5" height="5" fill={bg} />
      {cells.map(([x, y]) => (
        <rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" fill={fg} />
      ))}
    </svg>
  );
}

/**
 * An address with its trusted label (if any), copy and the explorer link. Every address (people,
 * vaults, contracts, tokens) shows as litho1…, as in Thanos Wallet. 0x… is the secondary form: its
 * own line under the litho1 address in full views, and the "0x" switch in compact ones.
 */
export function AddressText({ address, full }: { address: string; full?: boolean }) {
  const { registry, config } = useApp();
  const [showEvm, setShowEvm] = useState(false);
  const a = parseAddress(address);
  if (!a) return <span className="mono">{address}</span>;
  const label = registry.lookup(a)?.label;
  const litho = toLithoAddress(a);
  const url = explorerAddressUrl(config.chain, a);
  const explorer = url && (
    <a className="explorer-link" href={url} target="_blank" rel="noreferrer noopener" title="View on the explorer">
      ↗
    </a>
  );
  if (full) {
    return (
      <span className="address address-full" title={`${litho}\n${a}`}>
        <Identicon address={a} size={18} />
        {label && <span className="address-label">{label}</span>}
        <span className="address-forms">
          <span className="address-form">
            <span className="mono" data-testid="address-litho">{litho}</span>
            <CopyButton text={litho} label="⧉" />
            {explorer}
          </span>
          <span className="address-form address-secondary">
            <span className="mono" data-testid="address-evm">{a}</span>
            <CopyButton text={a} label="⧉" />
          </span>
        </span>
      </span>
    );
  }
  const shown = showEvm ? a : litho;
  return (
    <span className="address" title={`${litho}\n${a}`}>
      <Identicon address={a} size={18} />
      {label && <span className="address-label">{label}</span>}
      <span className="mono">{showEvm ? shortEvmAddress(a, 6) : shortAccount(a, 6)}</span>
      <CopyButton text={shown} label="⧉" />
      <button
        type="button"
        className="address-switch"
        aria-pressed={showEvm}
        title={showEvm ? "Show the litho1 address" : "Show the 0x address"}
        onClick={() => setShowEvm((x) => !x)}
      >
        {showEvm ? "litho1" : "0x"}
      </button>
      {explorer}
    </span>
  );
}

/**
 * Until the vault factory is deployed on this chain, nothing can be created or found: say so
 * plainly instead of showing an empty app.
 */
export function NotDeployedNotice() {
  const { config, session } = useApp();
  return (
    <div className="deploy-banner" role="status" data-testid="not-deployed">
      <strong>Litho Vault is not live on {config.chain.name} yet</strong>
      <p>
        {session?.address ? "Your wallet is connected and its funds are unaffected: this is not about your balance. " : ""}
        The Litho Vault contracts (the factory that creates every vault) have not been deployed on this network (chain {config.chain.id}) yet, so no vault can be
        created, imported or found here. That one-time deployment follows the launch approval; after it this page works, with nothing to change on your side.
      </p>
    </div>
  );
}

export function TxLink({ hash }: { hash: string }) {
  const { config } = useApp();
  const url = explorerTxUrl(config.chain, hash);
  return url ? (
    <a className="mono" href={url} target="_blank" rel="noreferrer noopener">
      {hash.slice(0, 10)}…
    </a>
  ) : (
    <span className="mono" title={hash}>
      {hash.slice(0, 10)}…
    </span>
  );
}

export function Amount({ value, decimals = 18, symbol = "LITHO" }: { value: bigint; decimals?: number; symbol?: string }) {
  return (
    <span className="amount">
      {formatAmount(value, decimals)} {symbol}
    </span>
  );
}

const STATE_CLASS: Record<ProposalState, string> = {
  0: "muted",
  1: "warning",
  2: "info",
  3: "success",
  4: "muted",
  5: "muted",
  6: "danger",
  7: "danger",
};

export function StateBadge({ state }: { state: ProposalState }) {
  return (
    <span className={`badge badge-${STATE_CLASS[state]}`} data-testid="state-badge">
      {PROPOSAL_STATE_LABEL[state]}
    </span>
  );
}

export function SignerTypeBadge({ type }: { type: SignerType }) {
  return <span className={`badge badge-type-${type}`}>{SIGNER_TYPE_LABEL[type]}</span>;
}

export function Badge({ children, tone = "muted" }: { children: ReactNode; tone?: "muted" | "info" | "success" | "warning" | "danger" }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Warnings({ warnings }: { warnings: Warning[] }) {
  if (!warnings.length) return null;
  return (
    <ul className="warnings" data-testid="warnings">
      {warnings.map((w, i) => (
        <li key={`${w.code}-${i}`} className={`warning warning-${w.level}`} data-code={w.code}>
          <strong>{w.level === "danger" ? "Danger" : w.level === "warning" ? "Warning" : "Note"}:</strong> {w.message}
        </li>
      ))}
    </ul>
  );
}

export function ErrorText({ error }: { error: string | null | undefined }) {
  return error ? (
    <p className="error-text" role="alert">
      {error}
    </p>
  ) : null;
}

export function Loading({ what = "Loading" }: { what?: string }) {
  return <p className="muted">{what}…</p>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty muted">{children}</p>;
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // Rendered on <body>: a dialog opened from inside the sticky top bar (which blurs what is behind
  // it) would otherwise be confined to the top bar's layer and hidden behind the page.
  return createPortal(
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={title} onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <header className="modal-header">
          <h2>{title}</h2>
          <button type="button" className="btn btn-ghost" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function Select<T extends string | number>({
  value,
  options,
  onChange,
  testId,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  testId?: string;
}) {
  return (
    <select
      className="input"
      value={String(value)}
      data-testid={testId}
      onChange={(e) => {
        const found = options.find((o) => String(o.value) === e.target.value);
        if (found) onChange(found.value);
      }}
    >
      {options.map((o) => (
        <option key={String(o.value)} value={String(o.value)}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

export function Checkbox({ checked, onChange, children, testId }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode; testId?: string }) {
  return (
    <label className="checkbox">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} data-testid={testId} />
      <span>{children}</span>
    </label>
  );
}
