import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { displayAccount } from "@litho-vault/sdk";

/**
 * Minimal hash router: works on any static host, in extension pages and in Electron's file://
 * without server rewrites.
 */
export function currentPath(): string {
  const hash = typeof window === "undefined" ? "" : window.location.hash;
  const path = hash.startsWith("#") ? hash.slice(1) : hash;
  return path.startsWith("/") ? path : "/";
}

export function navigate(path: string) {
  if (currentPath() !== path) window.location.hash = path;
}

/**
 * The address in a vault link. `/v/:address` is the only route that carries one, and every link
 * the app builds goes through here, so the address bar reads `litho1…` like the rest of the app.
 * `/v/0x…` still opens the vault and is rewritten to this form on arrival (see Routes).
 */
export function vaultPath(address: string, sub = ""): string {
  return `/v/${displayAccount(address)}${sub}`;
}

/**
 * Replaces the current path in place. No history entry is added, so Back still leaves the vault
 * rather than returning to the address the link was written with.
 */
export function replacePath(path: string) {
  if (currentPath() === path) return;
  window.history.replaceState(window.history.state, "", `${window.location.href.split("#")[0]}#${path}`);
  // replaceState does not fire hashchange, and useRoute listens for it.
  window.dispatchEvent(new Event("hashchange"));
}

export function useRoute(): string {
  const [path, setPath] = useState(currentPath);
  useEffect(() => {
    const onChange = () => setPath(currentPath());
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return path;
}

/** Matches "/v/:address/proposals/:id" style patterns. */
export function match(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/").filter(Boolean);
  const s = path.split("?")[0]!.split("/").filter(Boolean);
  if (p.length !== s.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i]!.startsWith(":")) {
      try {
        params[p[i]!.slice(1)] = decodeURIComponent(s[i]!);
      } catch {
        return null; // malformed escape in a hand-edited link
      }
    } else if (p[i] !== s[i]) return null;
  }
  return params;
}

export function Link({
  to,
  children,
  className,
  ariaLabel,
  // A link that repeats one beside it (a row's avatar next to its name) is clickable but should
  // not be a second tab stop or a second announcement: pass ariaHidden and tabIndex={-1}.
  ariaHidden,
  tabIndex,
}: {
  to: string;
  children: ReactNode;
  className?: string;
  ariaLabel?: string;
  ariaHidden?: boolean;
  tabIndex?: number;
}) {
  const onClick = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(to);
  };
  return (
    <a href={`#${to}`} onClick={onClick} className={className} aria-label={ariaLabel} aria-hidden={ariaHidden} tabIndex={tabIndex}>
      {children}
    </a>
  );
}
