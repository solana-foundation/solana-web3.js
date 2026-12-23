'use client';

import {useWallet} from '@solana/wallet-adapter';

export function SignatureScheme() {
  const {connected, typedSigner} = useWallet();
  return connected ? (typedSigner?.signatureScheme ?? 'ed25519') : '—';
}
