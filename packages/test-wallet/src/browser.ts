import {createKeyPairSignerFromBytes} from '@solana/kit';
import {registerWallet} from '@wallet-standard/wallet';

import type {SigningMode} from './approvals.js';
import {createMlDsa44Signer} from './ml-dsa-44-signer.js';
import {
  MESSAGE_FEATURES,
  TEST_WALLET_FEATURES,
  createTestWallet,
} from './wallet.js';

export interface TestWalletConfig {
  chains: `solana:${string}`[];
  delay?: number;
  mode?: SigningMode;
  name: string;
  rpcUrl: string;
  /** Signature scheme of the account (default: `ed25519`). */
  scheme?: 'ed25519' | 'ml-dsa-44';
  /** A 64-byte Solana CLI keypair. Its first 32 bytes seed an ML-DSA-44 account. */
  secretKey: number[];
}

declare const __TEST_WALLET_CONFIG__: TestWalletConfig;

const ICON =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAzMiAzMiI+PHJlY3Qgd2lkdGg9IjMyIiBoZWlnaHQ9IjMyIiByeD0iNiIgZmlsbD0iIzk5NDVGRiIvPjx0ZXh0IHg9IjE2IiB5PSIyMiIgZm9udC1zaXplPSIxNiIgZm9udC1mYW1pbHk9Im1vbm9zcGFjZSIgZmlsbD0iI2ZmZiIgdGV4dC1hbmNob3I9Im1pZGRsZSI+QTwvdGV4dD48L3N2Zz4=' as const;

void (async () => {
  const {scheme, secretKey, ...config} = __TEST_WALLET_CONFIG__;
  const isMlDsa44 = scheme === 'ml-dsa-44';
  const signer = isMlDsa44
    ? await createMlDsa44Signer(new Uint8Array(secretKey.slice(0, 32)))
    : await createKeyPairSignerFromBytes(new Uint8Array(secretKey));
  const {approvals, wallet} = await createTestWallet({
    ...config,
    features: isMlDsa44
      ? TEST_WALLET_FEATURES.filter(
          feature => !MESSAGE_FEATURES.includes(feature),
        )
      : TEST_WALLET_FEATURES,
    icon: ICON,
    signers: [signer],
    supportedTransactionVersions: isMlDsa44 ? [2] : ['legacy', 0, 1, 2],
  });
  Object.assign(window, {
    __testWallet: {
      address: signer.address,
      approve: approvals.approve,
      get mode() {
        return approvals.mode;
      },
      pending: approvals.pending,
      reject: approvals.reject,
      setMode: approvals.setMode,
    },
  });
  registerWallet(wallet);
})();
