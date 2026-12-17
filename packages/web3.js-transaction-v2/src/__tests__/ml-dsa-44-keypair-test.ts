import {ml_dsa44} from '@noble/post-quantum/ml-dsa.js';
import {PublicKey, SystemProgram} from '@solana/web3.js';
import {ML_DSA_44} from '@solana/web3.js-signature-schemes';
import {describe, expect, it} from 'vitest';

import {MlDsa44Keypair} from '../index.js';

const encoder = new TextEncoder();

async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
  const data = Uint8Array.from(parts.flatMap(part => [...part]));
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The SIMD-0759 typed signer address formula, computed without web3.js. */
async function computeSignerAddressBytes(
  mlDsaPublicKey: Uint8Array,
  bump: number,
): Promise<Uint8Array> {
  return await sha256(
    encoder.encode('typed-signer'),
    Uint8Array.of(0x01),
    await sha256(mlDsaPublicKey),
    Uint8Array.of(bump),
    SystemProgram.programId.toBytes(),
    encoder.encode('ProgramDerivedAddress'),
  );
}

describe('MlDsa44Keypair', () => {
  const seed = new Uint8Array(32).fill(7);

  it('derives the same keypair from the same seed', async () => {
    const first = await MlDsa44Keypair.fromSeed(seed);
    const second = await MlDsa44Keypair.fromSeed(seed);

    expect(second.mlDsaPublicKey).toEqual(first.mlDsaPublicKey);
    expect(second.signerAddress.equals(first.signerAddress)).toBe(true);
    expect(second.bump).toBe(first.bump);
    expect(second.seed).toEqual(seed);
  });

  it('derives the ML-DSA key from sha256(prefix || seed) with KeyGen_internal', async () => {
    const xi = await sha256(
      encoder.encode('solana-ml-dsa-44-key-derive-v1'),
      seed,
    );
    const expected = await ML_DSA_44.generateKeyPair(xi);

    const keypair = await MlDsa44Keypair.fromSeed(seed);

    expect(keypair.mlDsaPublicKey).toEqual(expected.publicKey);
  });

  it('matches the Rust reference seed-to-address vector', async () => {
    const referenceSeed = Uint8Array.from({length: 32}, (_, index) => index);

    const keypair = await MlDsa44Keypair.fromSeed(referenceSeed);

    expect(toHex(await sha256(keypair.mlDsaPublicKey))).toBe(
      '7b23206e4dcccb0e31ebf5983ea3690ef755e204341c8e726e7f8ec177869ca7',
    );
    expect(keypair.signerAddress.toBase58()).toBe(
      'ANs5WiVVQwFjf89gEkMyDbSHCfKm2UznpRjMCkhfaRGz',
    );
    expect(keypair.bump).toBe(253);
  });

  it('derives an off-curve signer address from the public key and bump', async () => {
    const keypair = await MlDsa44Keypair.fromSeed(seed);

    const expected = await computeSignerAddressBytes(
      keypair.mlDsaPublicKey,
      keypair.bump,
    );

    expect(keypair.signerAddress.toBytes()).toEqual(expected);
    expect(PublicKey.isOnCurve(expected)).toBe(false);
  });

  it('uses the canonical bump', async () => {
    const keypair = await MlDsa44Keypair.fromSeed(seed);

    for (let bump = 255; bump > keypair.bump; bump--) {
      const candidate = await computeSignerAddressBytes(
        keypair.mlDsaPublicKey,
        bump,
      );
      expect(PublicKey.isOnCurve(candidate)).toBe(true);
    }
  });

  it('signs with the pure variant and the signer address as context', async () => {
    const keypair = await MlDsa44Keypair.fromSeed(seed);
    const message = encoder.encode('hello');

    const signature = await keypair.signBytes(message);

    expect(signature).toHaveLength(2420);
    expect(
      ml_dsa44.verify(signature, message, keypair.mlDsaPublicKey, {
        context: keypair.signerAddress.toBytes(),
      }),
    ).toBe(true);
    expect(ml_dsa44.verify(signature, message, keypair.mlDsaPublicKey)).toBe(
      false,
    );
  });

  it('restores a generated keypair from its seed', async () => {
    const generated = await MlDsa44Keypair.generate();

    const restored = await MlDsa44Keypair.fromSeed(generated.seed);

    expect(restored.signerAddress.equals(generated.signerAddress)).toBe(true);
  });

  it('stores the seed it derived from when the input changes while deriving', async () => {
    const input = Uint8Array.from(seed);

    const pending = MlDsa44Keypair.fromSeed(input);
    input.fill(0);
    const keypair = await pending;

    expect(keypair.seed).toEqual(seed);
  });

  it('rejects a seed that is not 32 bytes', async () => {
    await expect(MlDsa44Keypair.fromSeed(new Uint8Array(31))).rejects.toThrow(
      'ML-DSA-44 seed must be 32 bytes but found 31',
    );
  });
});
