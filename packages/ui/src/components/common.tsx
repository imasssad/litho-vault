import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useApp } from "@litho-vault/app-core";
import { coinLogo } from "../brand/coinLogos";
import { cn } from "../lib/cn";
import { Button as ShadButton } from "./ui/button";
import { Card as ShadCard, CardActions, CardHeader, CardTitle } from "./ui/card";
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
  toLithoAddress,
  type SignerType,
  type Warning,
  type CreationHold,
} from "@litho-vault/sdk";

/**
 * The card every screen uses. Now rendered by the shadcn Card underneath, with the same props.
 *
 * Converting it here rather than screen by screen is the point: all 17 screens import this one
 * component, so they take the new styling together and none of them had to change. The `card`,
 * `card-header` and `card-actions` class names are kept by the shadcn parts, because the e2e suite
 * closes on `.card` and styles.css still reaches children through those names.
 */
export function Card({ title, actions, children, id }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; id?: string }) {
  return (
    <ShadCard id={id}>
      {(title || actions) && (
        <CardHeader>
          {title && <CardTitle>{title}</CardTitle>}
          {actions && <CardActions>{actions}</CardActions>}
        </CardHeader>
      )}
      {children}
    </ShadCard>
  );
}

/** This app's button kinds, mapped onto shadcn's variant names. */
const BUTTON_VARIANT = {
  primary: "default",
  secondary: "secondary",
  danger: "destructive",
  ghost: "ghost",
} as const;

export function Button({
  children,
  onClick,
  kind = "secondary",
  disabled,
  type = "button",
  testId,
  title,
  className,
}: {
  children: ReactNode;
  onClick?: () => void;
  kind?: "primary" | "secondary" | "danger" | "ghost";
  disabled?: boolean;
  type?: "button" | "submit";
  testId?: string;
  title?: string;
  /** Extra classes, for size or placement; the kind still decides the colour. */
  className?: string;
}) {
  return (
    <ShadButton
      type={type}
      variant={BUTTON_VARIANT[kind]}
      // `btn btn-<kind>` stays for the hand-written rules and for any selector that depends on it.
      // Those rules live in @layer base now, so the shadcn utilities win wherever the two disagree
      // and the legacy declarations that do not conflict still apply.
      className={cn(`btn btn-${kind}`, className)}
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      title={title}
    >
      {children}
    </ShadButton>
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
 * Address input: takes litho1… (also accepts a pasted 0x… address, converted on the spot — 0x is
 * never shown). Confirms a pasted 0x address with its litho1… form, and the address-book label as
 * you type. Picks fill in litho1…. Consumers parse the value with `parseAddress`.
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
  // Confirms a pasted 0x address with its litho1 form; nothing extra once it already reads litho1.
  const other = parsed && !isLithoAddress(v) ? toLithoAddress(parsed) : null;
  // Picked rather than pasted: a recipient from the address book, a token from the known list.
  const book: { address: string; label: string; symbol?: string }[] =
    picks === "tokens"
      ? config.knownTokens.map((t) => ({
          address: displayAccount(t.address),
          label: t.name && t.name !== t.symbol ? `${t.symbol} (${t.name})` : t.symbol,
          symbol: t.symbol,
        }))
      : [
          ...userData.contacts.map((c) => ({ address: displayAccount(c.address), label: c.label })),
          ...userData.vaults.filter((x) => x.chainId === config.chain.id).map((x) => ({ address: displayAccount(x.address), label: `${x.name} (vault)` })),
        ];
  return (
    <div className="address-input">
      <TextInput value={value} onChange={onChange} placeholder={placeholder ?? "litho1…"} testId={testId} mono />
      {book.length > 0 && (
        <Select
          className="book-pick"
          value=""
          // A token is picked by its mark as much as by its name.
          options={book.map((b) => ({ value: b.address, label: b.label, detail: shortAccount(b.address), icon: b.symbol ? <CoinIcon symbol={b.symbol} size={18} /> : undefined }))}
          placeholder={picks === "tokens" ? "Pick a known token…" : "Pick from the address book…"}
          ariaLabel={picks === "tokens" ? "Pick a known token" : "Pick from the address book"}
          testId={testId ? `${testId}-book` : undefined}
          onChange={(v) => v && onChange(v)}
        />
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

/** Sizes given in components are scaled like the stylesheet's (1.254x the Thanos base). */
export const UI_SCALE = 1.254;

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

/** Deterministic color for a symbol, stable everywhere it is shown (not from the chain or any
 *  address, since an untrusted token's symbol is just text — see Registry.symbolClash). */
function symbolHue(symbol: string): number {
  let h = 0;
  for (let i = 0; i < symbol.length; i++) h = (h * 31 + symbol.charCodeAt(i)) >>> 0;
  return h % 360;
}

/**
 * A small coin next to an amount or a token picker row.
 *
 * A logo is shown when one is bundled for the symbol (see brand/coinLogos.ts). Otherwise the coin
 * is drawn from the symbol itself: its first letter on a color unique to that symbol, so the same
 * token reads the same everywhere in the app, and LITHO, the native asset, always gets the brand
 * color. Nothing is ever fetched — the CSP is `img-src 'self' data:`, and loading a logo from a
 * token list or a CDN would both fail and tell that host which vault is being looked at.
 */
export function CoinIcon({ symbol, size = 16 }: { symbol: string; size?: number }) {
  const px = Math.round(size * UI_SCALE);
  const upper = (symbol || "?").trim().toUpperCase();
  const logo = coinLogo(upper);
  if (logo) {
    // Bundled with the app, so there is no load failure to handle and no layout shift: the box is
    // the same size as the lettered coin it replaces.
    return <img className="coin-icon coin-icon-logo" style={{ width: px, height: px }} src={logo} alt="" title={symbol} />;
  }
  const background = upper === "LITHO" ? "var(--primary)" : `hsl(${symbolHue(upper)}, 60%, 40%)`;
  return (
    <span className="coin-icon" style={{ width: px, height: px, fontSize: Math.round(px * 0.56), background }} title={symbol} aria-hidden="true">
      {upper.slice(0, 1) || "?"}
    </span>
  );
}

/**
 * An address with its trusted label (if any), copy and the explorer link. Every address (people,
 * vaults, contracts, tokens) shows as litho1…, as in Thanos Wallet — the only form Litho Vault
 * ever displays. The 0x form is never shown; it is only ever an internal signing detail.
 */
export function AddressText({ address, full }: { address: string; full?: boolean }) {
  const { registry, config } = useApp();
  const a = parseAddress(address);
  if (!a) return <span className="mono">{address}</span>;
  const label = registry.lookup(a)?.label;
  const litho = toLithoAddress(a);
  // Passing the 0x form is fine: explorerAddressUrl links the litho1 form whatever it is given,
  // so the href and the text on screen are always the same address.
  const url = explorerAddressUrl(config.chain, a);
  const explorer = url && (
    <a className="explorer-link" href={url} target="_blank" rel="noreferrer noopener" title="View on the explorer">
      ↗
    </a>
  );
  if (full) {
    return (
      <span className="address address-full" title={litho}>
        <Identicon address={a} size={18} />
        {label && <span className="address-label">{label}</span>}
        <span className="address-forms">
          <span className="address-form">
            <span className="mono" data-testid="address-litho">{litho}</span>
            <CopyButton text={litho} label="⧉" />
            {explorer}
          </span>
        </span>
      </span>
    );
  }
  return (
    <span className="address" title={litho}>
      <Identicon address={a} size={18} />
      {label && <span className="address-label">{label}</span>}
      <span className="mono">{shortAccount(a, 6)}</span>
      <CopyButton text={litho} label="⧉" />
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

/**
 * Shown in place of the create-vault form while new custody is withheld on
 * this release (sdk: vaultCreationHold). Distinct from NotDeployedNotice on
 * purpose: there the contracts are absent, here they are deployed and working
 * and the pause is a decision — saying "not deployed" would be false, and
 * saying nothing would leave a form that fails at the last step.
 */
export function CreationHeldNotice({ hold }: { hold: CreationHold }) {
  const { config } = useApp();
  return (
    <div className="deploy-banner" role="status" data-testid="creation-held">
      <strong>New vaults are paused on {config.chain.name}</strong>
      <p>{hold.reason}</p>
      <p>
        <strong>When this lifts:</strong> {hold.lifts}
      </p>
      <p>Vaults you already have keep working: open, propose, approve and execute are all unaffected.</p>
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

/**
 * An amount with its coin's mark. `size` is the mark's, in the same units as `CoinIcon`: it is
 * given where the text around it is large, so the mark grows with the number rather than sitting
 * beside it as a speck.
 */
export function Amount({
  value,
  decimals = 18,
  symbol = "LITHO",
  maxFraction,
  size = 17,
}: {
  value: bigint;
  decimals?: number;
  symbol?: string;
  maxFraction?: number;
  size?: number;
}) {
  return (
    <span className="amount">
      <CoinIcon symbol={symbol} size={size} />
      {formatAmount(value, decimals, maxFraction)} {symbol}
    </span>
  );
}

/**
 * An asset as a holder recognises it: its mark and symbol. An asset whose symbol we have not read
 * (an unlisted token) falls back to its address, which is the only honest thing left to show.
 */
export function AssetLabel({ asset, symbol, size = 17 }: { asset?: string; symbol?: string; size?: number }) {
  if (symbol) {
    return (
      <span className="amount">
        <CoinIcon symbol={symbol} size={size} /> {symbol}
      </span>
    );
  }
  return asset ? <AddressText address={asset} /> : <span className="muted">—</span>;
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

export interface SelectOption<T> {
  value: T;
  label: string;
  /** Secondary text on the right of the item (e.g. a short address). */
  detail?: string;
  /** Drawn before the label (e.g. a token's coin mark). */
  icon?: ReactNode;
}

const ChevronIcon = () => (
  <svg className="select-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m6 9 6 6 6-6" />
  </svg>
);
const CheckIcon = () => (
  <svg className="select-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 6 9 17l-5-5" />
  </svg>
);

type Placement = { left: number; minWidth: number; maxHeight: number; top?: number; bottom?: number; side: "top" | "bottom" };

/**
 * A dropdown in the style of shadcn/ui's Select: a button that opens a list on <body> (so no card
 * or scroll container clips it), placed below the button or above it when there is no room.
 * Keyboard: arrows, Home/End, Enter/Space, Escape, Tab and type-ahead. Styled only by the
 * stylesheet and positioned through the DOM style object, so the strict CSP (no inline <style>)
 * holds — which is why the shadcn package itself (Radix injects <style> tags) is not used.
 */
export function Select<T extends string | number>({
  value,
  options,
  onChange,
  testId,
  ariaLabel,
  className,
  placeholder,
}: {
  value: T;
  options: SelectOption<T>[];
  onChange: (v: T) => void;
  testId?: string;
  ariaLabel?: string;
  className?: string;
  /** Shown when no option has `value`. */
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [place, setPlace] = useState<Placement | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: "", at: 0 });
  const id = useId();
  const current = options.findIndex((o) => o.value === value);
  const selected = current >= 0 ? options[current] : undefined;

  const measure = useCallback(() => {
    const r = trigger.current?.getBoundingClientRect();
    if (!r) return;
    const gap = 6;
    const margin = 12;
    const below = window.innerHeight - r.bottom - gap - margin;
    const above = r.top - gap - margin;
    const up = below < 220 && above > below;
    setPlace({
      left: Math.max(margin, r.left),
      minWidth: r.width,
      maxHeight: Math.max(120, Math.min(up ? above : below, 420)),
      ...(up ? { bottom: window.innerHeight - r.top + gap } : { top: r.bottom + gap }),
      side: up ? "top" : "bottom",
    });
  }, []);

  const show = () => {
    setActive(current >= 0 ? current : 0);
    measure();
    setOpen(true);
  };
  const hide = (focusTrigger = true) => {
    setOpen(false);
    if (focusTrigger) trigger.current?.focus();
  };
  const choose = (i: number) => {
    const o = options[i];
    if (o) onChange(o.value);
    hide();
  };
  const typeAhead = (key: string, from: number) => {
    const now = Date.now();
    typed.current = { text: now - typed.current.at < 700 ? typed.current.text + key.toLowerCase() : key.toLowerCase(), at: now };
    const text = typed.current.text;
    for (let k = 1; k <= options.length; k++) {
      const i = (from + (text.length > 1 ? 0 : 1) + k - 1) % options.length;
      if (options[i]!.label.toLowerCase().startsWith(text)) return i;
    }
    return -1;
  };

  useEffect(() => {
    if (!open) return;
    list.current?.focus({ preventScroll: true });
    const outside = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!list.current?.contains(t) && !trigger.current?.contains(t)) hide(false);
    };
    const reposition = (e: Event) => {
      if (e.target instanceof Node && list.current?.contains(e.target)) return;
      measure();
    };
    const close = () => hide(false);
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", close);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, measure]);

  // Keep the list inside the window horizontally once its real width is known.
  useLayoutEffect(() => {
    const el = list.current;
    if (!open || !el || !place) return;
    const overflow = el.getBoundingClientRect().right - (window.innerWidth - 12);
    if (overflow > 0) el.style.left = `${Math.max(12, place.left - overflow)}px`;
  }, [open, place]);

  useEffect(() => {
    if (open) list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  const onTriggerKey = (e: ReactKeyboardEvent) => {
    if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
      e.preventDefault();
      show();
    } else if (e.key.length === 1 && /\S/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const i = typeAhead(e.key, current);
      if (i >= 0) onChange(options[i]!.value);
    }
  };
  const onListKey = (e: ReactKeyboardEvent) => {
    const last = options.length - 1;
    const move: Record<string, () => number> = {
      ArrowDown: () => Math.min(last, active + 1),
      ArrowUp: () => Math.max(0, active - 1),
      Home: () => 0,
      End: () => last,
      PageDown: () => Math.min(last, active + 8),
      PageUp: () => Math.max(0, active - 8),
    };
    if (move[e.key]) {
      e.preventDefault();
      setActive(move[e.key]!());
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      choose(active);
    } else if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      hide();
    } else if (e.key.length === 1 && /\S/.test(e.key)) {
      const i = typeAhead(e.key, active);
      if (i >= 0) setActive(i);
    }
  };

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`input select-trigger${className ? ` ${className}` : ""}`}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={ariaLabel}
        data-testid={testId}
        data-value={String(value)}
        onClick={() => (open ? hide() : show())}
        onKeyDown={onTriggerKey}
      >
        <span className={`select-value${selected ? "" : " select-placeholder"}`}>{selected?.label ?? placeholder ?? ""}</span>
        <ChevronIcon />
      </button>
      {open &&
        place &&
        createPortal(
          <div
            ref={list}
            id={id}
            className="select-content"
            role="listbox"
            tabIndex={-1}
            aria-label={ariaLabel}
            aria-activedescendant={`${id}-${active}`}
            data-side={place.side}
            style={{ left: place.left, minWidth: place.minWidth, maxHeight: place.maxHeight, top: place.top, bottom: place.bottom }}
            onKeyDown={onListKey}
          >
            {options.map((o, i) => (
              <div
                key={String(o.value)}
                id={`${id}-${i}`}
                role="option"
                aria-selected={o.value === value}
                className="select-item"
                data-index={i}
                data-active={i === active || undefined}
                data-testid={testId ? `${testId}-option` : undefined}
                data-value={String(o.value)}
                onPointerMove={() => i !== active && setActive(i)}
                onClick={() => choose(i)}
              >
                {o.icon}
                <span className="select-label">{o.label}</span>
                {o.detail && <span className="select-detail">{o.detail}</span>}
                {o.value === value && <CheckIcon />}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </>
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
