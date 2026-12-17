import {falcon512padded} from '@noble/post-quantum/falcon.js';
import {ml_dsa44} from '@noble/post-quantum/ml-dsa.js';
import {
  slh_dsa_sha2_128f,
  slh_dsa_sha2_128s,
} from '@noble/post-quantum/slh-dsa.js';
import type {Signer} from '@noble/post-quantum/utils.js';
import {Keypair, PublicKey, SystemProgram} from '@solana/web3.js';
import {describe, expect, it, vi} from 'vitest';

import {
  ED25519,
  FALCON_512,
  ML_DSA_44,
  type SignatureScheme,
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

  it('resolves false for an off-curve public key where WebCrypto refuses to import it', async () => {
    const [address] = await PublicKey.findProgramAddress(
      [new TextEncoder().encode('off-curve')],
      SystemProgram.programId,
    );
    const importKey = vi
      .spyOn(globalThis.crypto.subtle, 'importKey')
      .mockRejectedValue(new DOMException('invalid key', 'DataError'));

    try {
      expect(
        await ED25519.verify(
          new Uint8Array(64),
          new Uint8Array(1),
          address.toBytes(),
        ),
      ).toBe(false);
    } finally {
      importKey.mockRestore();
    }
  });
});

const NOBLE_SIGNERS: ReadonlyArray<[SignatureScheme, Signer]> = [
  [FALCON_512, falcon512padded],
  [ML_DSA_44, ml_dsa44],
  [SLH_DSA_SHA2_128F, slh_dsa_sha2_128f],
  [SLH_DSA_SHA2_128S, slh_dsa_sha2_128s],
];

for (const [scheme, noble] of NOBLE_SIGNERS) {
  describe(`${scheme.name} against @noble/post-quantum`, () => {
    const seed = Uint8Array.from({length: scheme.seedLength}, (_, i) => i);
    const message = new TextEncoder().encode('hello');

    it('derives the same keys as noble keygen', async () => {
      const expected = noble.keygen(seed);

      const keyPair = await scheme.generateKeyPair(seed);

      expect(keyPair.publicKey).toEqual(expected.publicKey);
      expect(keyPair.secretKey).toEqual(expected.secretKey);
    });

    it('produces signatures noble verifies with its default options', async () => {
      const {publicKey, secretKey} = await scheme.generateKeyPair(seed);

      const signature = await scheme.sign(message, secretKey);

      expect(noble.verify(signature, message, publicKey)).toBe(true);
    }, 30_000);

    it.runIf(scheme.maxContextLength > 0)(
      'produces signatures noble verifies with the same context',
      async () => {
        const {publicKey, secretKey} = await scheme.generateKeyPair(seed);
        const context = new TextEncoder().encode('context');

        const signature = await scheme.sign(message, secretKey, context);

        expect(noble.verify(signature, message, publicKey, {context})).toBe(
          true,
        );
        expect(noble.verify(signature, message, publicKey)).toBe(false);
      },
      30_000,
    );
  });
}
