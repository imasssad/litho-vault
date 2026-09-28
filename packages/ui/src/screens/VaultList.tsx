import { useState } from "react";
import { useApp, useAsync } from "@litho-vault/app-core";
import { shortAddress, type VaultCreatedEvent } from "@litho-vault/sdk";
import { AddressText, Button, Card, Empty, ErrorText, Identicon } from "../components/common";
import { Link, navigate } from "../router";

export function VaultList() {
  const { userData, config, updateUserData, session, factory, readProvider } = useApp();
  const vaults = userData.vaults.filter((v) => v.chainId === config.chain.id);
  const [scan, setScan] = useState(false);

  const found = useAsync<VaultCreatedEvent[] | null>(async () => {
    if (!scan || !session?.address) return null;
    const me = session.address.toLowerCase();
    if (config.indexerUrl) {
      const res = await fetch(`${config.indexerUrl.replace(/\/$/, "")}/v1/signers/${session.address}/vaults`);
      if (res.ok) {
        const body = (await res.json()) as { vaults: { address: string; createdBlock: number }[] };
        return body.vaults.map((v) => ({ account: v.address, creator: "", salt: "", signers: [], threshold: 0n, minHumanApprovals: 0n, blockNumber: v.createdBlock, transactionHash: "" }));
      }
    }
    if (!factory) return [];
    const latest = await readProvider.getBlockNumber();
    const created = await factory.createdVaults(config.chain.contracts?.deployBlock ?? Math.max(0, latest - 50_000), latest);
    return created.filter((c) => c.signers.some((s) => s.address.toLowerCase() === me));
  }, [scan, session?.address]);

  return (
    <div className="stack">
      <Card
        title="Your vaults"
        actions={
          <>
            <Button kind="primary" onClick={() => navigate("/create")} testId="nav-create">
              Create vault
            </Button>
            <Button onClick={() => navigate("/import")} testId="nav-import">
              Import or watch
            </Button>
          </>
        }
      >
        {vaults.length === 0 ? (
          <Empty>No vaults yet. Create one, or import an existing vault by its address.</Empty>
        ) : (
          <ul className="vault-list" data-testid="vault-list">
            {vaults.map((v) => (
              <li key={v.address} className="vault-row">
                <span className="vault-avatar-sm">
                  <Identicon address={v.address} size={40} />
                </span>
                <div className="vault-row-main">
                  <Link to={`/v/${v.address}`} className="vault-link">
                    {v.name}
                  </Link>
                  <span className="mono muted small" title={v.address}>{shortAddress(v.address, 8)}</span>
                </div>
                <Link to={`/v/${v.address}`} className="btn btn-secondary btn-small">
                  Open
                </Link>
                <Button
                  kind="ghost"
                  onClick={() => void updateUserData((d) => ({ ...d, vaults: d.vaults.filter((x) => x.address !== v.address || x.chainId !== v.chainId) }))}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {session?.address && (
        <Card title="Find vaults you sign for">
          <p className="field-hint">
            {config.indexerUrl ? "Looks up vaults where your address is a signer." : "Scans the factory's recent vault creations for your address."}
          </p>
          <Button onClick={() => setScan(true)} disabled={found.loading && scan}>
            Search
          </Button>
          <ErrorText error={found.error} />
          {found.data && found.data.length === 0 && <Empty>No vaults found for {session.address}.</Empty>}
          {found.data && found.data.length > 0 && (
            <ul className="vault-list">
              {found.data.map((c) => (
                <li key={c.account} className="vault-row">
                  <AddressText address={c.account} />
                  <Button onClick={() => navigate(`/import?address=${c.account}`)}>Add</Button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
    </div>
  );
}
