import {
  generateKeyPairSigner,
  type KeyPairSigner,
  type TypedSigner,
} from '@solana/kit';
import {
  createMlDsa44Signer,
  createTestWallet,
  type TestWalletFeature,
} from '@solana/test-wallet';
import {Connection, SystemProgram} from '@solana/web3.js';
import {TransactionV2} from '@solana/web3.js-transaction-v2';
import {describe, expect, it, vi} from 'vitest';

import {testController} from '../helpers.js';

// An RPC of a cluster that runs v2 transactions (SIMD-0759) and serves airdrops.
const rpcUrl = process.env.V2_RPC_URL;
const AIRDROP_LAMPORTS = 100_000_000;
const TIMEOUT = 60_000;

const mlDsa44Signer = () =>
  createMlDsa44Signer(crypto.getRandomValues(new Uint8Array(32)));

describe.skipIf(!rpcUrl)('v2 transactions on a live cluster', () => {
  const connection = new Connection(rpcUrl ?? 'http://127.0.0.1', 'confirmed');

  async function assertLanded(id: string) {
    await vi.waitFor(
      async () => {
        const {value} = await connection.getSignatureStatus(id);
        expect(value?.confirmationStatus).toMatch(/confirmed|finalized/);
        expect(value!.err).toBeNull();
      },
      {interval: 1_000, timeout: TIMEOUT},
    );
  }

  it.each<
    [string, () => Promise<KeyPairSigner | TypedSigner>, TestWalletFeature]
  >([
    [
      'an ML-DSA-44 wallet that sends',
      mlDsa44Signer,
      'solana:signAndSendTransaction',
    ],
    [
      'an ML-DSA-44 wallet that only signs',
      mlDsa44Signer,
      'solana:signTransaction',
    ],
    [
      'an Ed25519 wallet',
      generateKeyPairSigner,
      'solana:signAndSendTransaction',
    ],
  ])(
    'lands a self-transfer from %s',
    async (name, createSigner, signingFeature) => {
      const {wallet} = await createTestWallet({
        features: ['standard:connect', signingFeature, 'solana:typedSigner'],
        name,
        rpcUrl,
        signers: [await createSigner()],
        supportedTransactionVersions: [2],
      });
      const owner = testController(wallet);
      owner.select(name);
      await owner.connect();
      const payer = owner.getSnapshot().publicKey!;
      await assertLanded(
        await connection.requestAirdrop(payer, AIRDROP_LAMPORTS),
      );

      const {blockhash} = await connection.getLatestBlockhash();
      const transaction = new TransactionV2({
        feePayer: payer,
        recentBlockhash: blockhash,
      })
        .add(
          SystemProgram.transfer({
            fromPubkey: payer,
            lamports: 1n,
            toPubkey: payer,
          }),
        )
        .setComputeUnitLimit(10_000)
        .setLoadedAccountsDataSizeLimit(1_000_000);
      const id = await owner.sendTransaction(transaction, connection);
      expect(id).toBe(transaction.id);
      await assertLanded(id);
    },
    3 * TIMEOUT,
  );
});
