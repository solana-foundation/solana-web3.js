'use client';

import {SolanaTypedSigner, useWallet} from '@solana/wallet-adapter';

export function SignatureScheme() {
  const {account, typedSigner} = useWallet();
  if (!account) return '—';
  return account.features.includes(SolanaTypedSigner)
    ? (typedSigner?.signatureScheme ?? 'unknown')
    : 'ed25519';
}
