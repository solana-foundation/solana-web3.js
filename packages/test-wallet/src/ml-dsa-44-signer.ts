import {
  ML_DSA_44_SIGNATURE_SCHEME,
  createTypedSigner,
  getAddressEncoder,
  type TypedSigner,
} from '@solana/kit';
import {ML_DSA_44} from '@solana/web3.js-signature-schemes';

export type MlDsa44Signer = TypedSigner &
  Readonly<{
    /** Signs `bytes` with the signer's 32-byte address as the context string. */
    signBytes: (bytes: Uint8Array) => Promise<Uint8Array>;
  }>;

/**
 * A Kit signer for the ML-DSA-44 account that SIMD-0759 derives from a 32-byte
 * secret seed. Its key is `KeyGen(sha256("solana-ml-dsa-44-key-derive-v1" || seed))`.
 */
export async function createMlDsa44Signer(
  seed: Uint8Array,
): Promise<MlDsa44Signer> {
  if (seed.length !== 32) {
    throw new Error(`An ML-DSA-44 seed must be 32 bytes (got ${seed.length}).`);
  }
  const xi = await crypto.subtle.digest(
    'SHA-256',
    new Uint8Array([
      ...new TextEncoder().encode('solana-ml-dsa-44-key-derive-v1'),
      ...seed,
    ]),
  );
  const {publicKey, secretKey} = await ML_DSA_44.generateKeyPair(
    new Uint8Array(xi),
  );
  const signer = await createTypedSigner({
    publicKey,
    scheme: ML_DSA_44_SIGNATURE_SCHEME,
    sign: (message, context) =>
      ML_DSA_44.sign(
        new Uint8Array(message),
        secretKey,
        new Uint8Array(context),
      ),
  });
  const context = new Uint8Array(getAddressEncoder().encode(signer.address));
  return Object.freeze({
    ...signer,
    signBytes: (bytes: Uint8Array) => ML_DSA_44.sign(bytes, secretKey, context),
  });
}
