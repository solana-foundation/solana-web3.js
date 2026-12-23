import type {SupportedTransactionVersions} from '@solana/wallet-adapter';

export type TransactionVersion = 'legacy' | 0 | 1 | 2;

export function supportsTransactionVersion(
  versions: SupportedTransactionVersions | null,
  version: TransactionVersion,
): boolean {
  return versions?.has(version) ?? false;
}
