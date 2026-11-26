import { spawn, type ChildProcess } from "node:child_process";
import { CONTRACTS_DIR } from "./artifacts";

/** Hardhat's public development mnemonic. Its keys are known to everyone: local chains only. */
export const DEV_MNEMONIC = "test test test test test test test test test test test junk";

export interface LocalNode {
  url: string;
  stop(): void;
}

/** Starts a Hardhat node (chain 31337) for local rehearsals and tests. */
export async function startLocalNode(port: number, timeoutMs = 60_000): Promise<LocalNode> {
  const child: ChildProcess = spawn("npx", ["hardhat", "node", "--hostname", "127.0.0.1", "--port", String(port)], {
    // npx is npx.cmd on Windows, which spawn cannot resolve without a shell.
    shell: process.platform === "win32",
    cwd: CONTRACTS_DIR,
    stdio: "ignore",
    detached: process.platform !== "win32",
  });
  const url = `http://127.0.0.1:${port}`;
  const stop = () => {
    try {
      if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGTERM");
      else child.kill("SIGTERM");
    } catch {
      // already gone
    }
  };
  const start = Date.now();
  for (;;) {
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      if (res.ok) return { url, stop };
    } catch {
      // not up yet
    }
    if (child.exitCode !== null) throw new Error("Hardhat node exited during start-up");
    if (Date.now() - start > timeoutMs) {
      stop();
      throw new Error("Hardhat node did not start");
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}
