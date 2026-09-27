import type { WalletSession } from "@litho-vault/app-core";
import type { ChainConfig } from "@litho-vault/sdk";

/** A platform-specific way to connect a wallet (e.g. the extension's Thanos tab bridge). */
export interface PlatformConnector {
  id: string;
  name: string;
  description: string;
  connect(chain: ChainConfig): Promise<WalletSession>;
}

export interface PlatformOptions {
  name: "web" | "extension" | "desktop";
  /** EIP-6963 injected wallets are available (a normal web page). */
  injected: boolean;
  walletConnect: boolean;
  connectors?: PlatformConnector[];
}
