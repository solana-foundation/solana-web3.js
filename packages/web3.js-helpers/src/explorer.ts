import type {Cluster} from '@solana/web3.js';

export type ExplorerLinkType = 'transaction' | 'tx' | 'address' | 'block';

const EXPLORER_PATHS: Record<ExplorerLinkType, string> = {
  address: 'address',
  block: 'block',
  transaction: 'tx',
  tx: 'tx',
};

/**
 * Builds a Solana Explorer URL for a transaction signature, address or block.
 *
 * `'localnet'` points the explorer at a validator on `http://localhost:8899`.
 */
export function getExplorerLink(
  linkType: ExplorerLinkType,
  id: string,
  cluster: Cluster | 'localnet' = 'mainnet',
): string {
  const url = new URL(
    `https://explorer.solana.com/${EXPLORER_PATHS[linkType]}/${encodeURIComponent(id)}`,
  );
  if (cluster === 'localnet') {
    url.searchParams.set('cluster', 'custom');
    url.searchParams.set('customUrl', 'http://localhost:8899');
  } else if (cluster !== 'mainnet' && cluster !== 'mainnet-beta') {
    url.searchParams.set('cluster', cluster);
  }
  return url.toString();
}
