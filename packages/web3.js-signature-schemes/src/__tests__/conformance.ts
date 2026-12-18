import {beforeAll, describe, expect, it} from 'vitest';

import type {SignatureScheme, SignatureSchemeKeyPair} from '../index.js';

const MESSAGE = new TextEncoder().encode('signature scheme conformance');
const CONTEXT = new TextEncoder().encode('conformance context');

function flipBit(bytes: Uint8Array, index: number): Uint8Array {
  const flipped = Uint8Array.from(bytes);
  flipped[index]! ^= 1;
  return flipped;
}

/**
 * The behaviour every {@link SignatureScheme} must have, whatever its
 * algorithm. Call it once per scheme from a test file.
 *
 * @param timeout Milliseconds allowed for each key generation or signature.
 */
export function describeSignatureSchemeConformance(
  scheme: SignatureScheme,
  timeout = 2000,
) {
  describe(`${scheme.name} conformance`, () => {
    let seed: Uint8Array;
    let keyPair: SignatureSchemeKeyPair;
    let otherKeyPair: SignatureSchemeKeyPair;
    let signature: Uint8Array;

    beforeAll(async () => {
      seed = Uint8Array.from({length: scheme.seedLength}, (_, i) => i);
      keyPair = await scheme.generateKeyPair(seed);
      otherKeyPair = await scheme.generateKeyPair(
        flipBit(seed, seed.length - 1),
      );
      signature = await scheme.sign(MESSAGE, keyPair.secretKey);
    }, timeout * 3);

    it('produces keys and signatures of the declared lengths', () => {
      expect(keyPair.publicKey).toHaveLength(scheme.publicKeyLength);
      expect(keyPair.secretKey).toHaveLength(scheme.secretKeyLength);
      expect(signature).toHaveLength(scheme.signatureLength);
    });

    it(
      'derives the same key pair from the same seed',
      async () => {
        const again = await scheme.generateKeyPair(seed);

        expect(again).toEqual(keyPair);
      },
      timeout,
    );

    it(
      'derives a different key pair when the first, middle or last seed byte differs',
      async () => {
        const firstByteChanged = await scheme.generateKeyPair(flipBit(seed, 0));
        const middleByteChanged = await scheme.generateKeyPair(
          flipBit(seed, seed.length >> 1),
        );
        const keyPairs = [
          keyPair,
          otherKeyPair,
          firstByteChanged,
          middleByteChanged,
        ].map(({publicKey, secretKey}) => [...publicKey, ...secretKey].join());

        expect(new Set(keyPairs)).toHaveLength(4);
      },
      timeout * 2,
    );

    it(
      'generates a fresh key pair on every call without a seed',
      async () => {
        const first = await scheme.generateKeyPair();
        const second = await scheme.generateKeyPair();

        expect(first.publicKey).toHaveLength(scheme.publicKeyLength);
        expect(first.publicKey).not.toEqual(second.publicKey);
      },
      timeout * 2,
    );

    it('verifies its own signature', async () => {
      const valid = await scheme.verify(signature, MESSAGE, keyPair.publicKey);

      expect(valid).toBe(true);
    });

    it('verifies its own signature under an explicitly empty context', async () => {
      const valid = await scheme.verify(
        signature,
        MESSAGE,
        keyPair.publicKey,
        new Uint8Array(0),
      );

      expect(valid).toBe(true);
    });

    it.runIf(scheme.maxContextLength > 0)(
      'verifies a signature only under the context it was signed with',
      async () => {
        const withContext = await scheme.sign(
          MESSAGE,
          keyPair.secretKey,
          CONTEXT,
        );

        const sameContext = await scheme.verify(
          withContext,
          MESSAGE,
          keyPair.publicKey,
          CONTEXT,
        );
        const emptyContext = await scheme.verify(
          withContext,
          MESSAGE,
          keyPair.publicKey,
        );
        const otherContext = await scheme.verify(
          withContext,
          MESSAGE,
          keyPair.publicKey,
          flipBit(CONTEXT, 0),
        );
        const signedWithEmptyContext = await scheme.verify(
          signature,
          MESSAGE,
          keyPair.publicKey,
          CONTEXT,
        );
        expect(sameContext).toBe(true);
        expect(emptyContext).toBe(false);
        expect(otherContext).toBe(false);
        expect(signedWithEmptyContext).toBe(false);
      },
      timeout,
    );

    it.runIf(scheme.maxContextLength > 0)(
      'signs and verifies under a context of the maximum length',
      async () => {
        const context = new Uint8Array(scheme.maxContextLength).fill(7);

        const withContext = await scheme.sign(
          MESSAGE,
          keyPair.secretKey,
          context,
        );

        expect(
          await scheme.verify(withContext, MESSAGE, keyPair.publicKey, context),
        ).toBe(true);
      },
      timeout,
    );

    it('throws when signing under a context longer than the maximum', async () => {
      const context = new Uint8Array(scheme.maxContextLength + 1);

      await expect(
        scheme.sign(MESSAGE, keyPair.secretKey, context),
      ).rejects.toThrow();
    });

    it('resolves false for a context longer than the maximum', async () => {
      const context = new Uint8Array(scheme.maxContextLength + 1);

      const valid = await scheme.verify(
        signature,
        MESSAGE,
        keyPair.publicKey,
        context,
      );

      expect(valid).toBe(false);
    });

    it('verifies a message passed as a view into a larger buffer', async () => {
      const backing = new Uint8Array([99, ...MESSAGE, 77]);
      const view = backing.subarray(1, 1 + MESSAGE.length);

      const valid = await scheme.verify(signature, view, keyPair.publicKey);

      expect(valid).toBe(true);
    });

    it.each([
      ['its first bit flipped', flipBit(MESSAGE, 0)],
      ['its last byte changed', flipBit(MESSAGE, MESSAGE.length - 1)],
      ['a byte appended', new Uint8Array([...MESSAGE, 0])],
      ['its last byte removed', MESSAGE.subarray(0, -1)],
    ])('rejects a signature over the message with %s', async (_, message) => {
      const valid = await scheme.verify(signature, message, keyPair.publicKey);

      expect(valid).toBe(false);
    });

    it('rejects a signature with its first or last byte changed', async () => {
      const firstChanged = await scheme.verify(
        flipBit(signature, 0),
        MESSAGE,
        keyPair.publicKey,
      );
      const lastChanged = await scheme.verify(
        flipBit(signature, signature.length - 1),
        MESSAGE,
        keyPair.publicKey,
      );

      expect(firstChanged).toBe(false);
      expect(lastChanged).toBe(false);
    });

    it('rejects a signature under another valid public key', async () => {
      const valid = await scheme.verify(
        signature,
        MESSAGE,
        otherKeyPair.publicKey,
      );

      expect(valid).toBe(false);
    });

    it('rejects a signature or public key of the wrong length', async () => {
      const shortSignature = await scheme.verify(
        signature.subarray(1),
        MESSAGE,
        keyPair.publicKey,
      );
      const shortPublicKey = await scheme.verify(
        signature,
        MESSAGE,
        keyPair.publicKey.subarray(1),
      );

      expect(shortSignature).toBe(false);
      expect(shortPublicKey).toBe(false);
    });

    it.each([
      ['zero', 0x00],
      ['one', 0xff],
    ])(
      'resolves false for a signature or public key of all-%s bits',
      async (_, fill) => {
        const malformedSignature = await scheme.verify(
          new Uint8Array(scheme.signatureLength).fill(fill),
          MESSAGE,
          keyPair.publicKey,
        );
        const malformedPublicKey = await scheme.verify(
          signature,
          MESSAGE,
          new Uint8Array(scheme.publicKeyLength).fill(fill),
        );

        expect(malformedSignature).toBe(false);
        expect(malformedPublicKey).toBe(false);
      },
    );

    it('throws on a seed of the wrong length', async () => {
      const shortSeed = new Uint8Array(scheme.seedLength - 1);

      await expect(scheme.generateKeyPair(shortSeed)).rejects.toThrow();
    });

    it('throws on a secret key of the wrong length', async () => {
      const shortSecretKey = keyPair.secretKey.subarray(1);

      await expect(scheme.sign(MESSAGE, shortSecretKey)).rejects.toThrow();
    });
  });
}
