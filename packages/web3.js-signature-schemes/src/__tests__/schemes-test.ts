import {Keypair} from '@solana/web3.js';
import {describe, expect, it} from 'vitest';

import {
  ED25519,
  FALCON_512,
  ML_DSA_44,
  SLH_DSA_SHA2_128F,
  SLH_DSA_SHA2_128S,
} from '../index.js';
import {describeSignatureSchemeConformance} from './conformance.js';

describeSignatureSchemeConformance(ED25519);
describeSignatureSchemeConformance(FALCON_512);
describeSignatureSchemeConformance(ML_DSA_44);
describeSignatureSchemeConformance(SLH_DSA_SHA2_128F);
describeSignatureSchemeConformance(SLH_DSA_SHA2_128S, 30_000);

describe('ED25519', () => {
  it('derives the same keys as Keypair.fromSeed', async () => {
    const seed = Uint8Array.from({length: 32}, (_, i) => i);
    const keypair = await Keypair.fromSeed(seed);

    const {publicKey, secretKey} = await ED25519.generateKeyPair(seed);

    expect(publicKey).toEqual(keypair.publicKey.toBytes());
    expect(secretKey).toEqual(keypair.secretKey);
  });

  it('produces a signature Keypair.verifySignature accepts', async () => {
    const keypair = await Keypair.generate();
    const message = new TextEncoder().encode('hello');

    const signature = await ED25519.sign(message, keypair.secretKey);

    expect(await keypair.verifySignature(signature, message)).toBe(true);
  });
});
