import {falcon512padded} from '@noble/post-quantum/falcon.js';
import {ml_dsa44} from '@noble/post-quantum/ml-dsa.js';
import {
  slh_dsa_sha2_128f,
  slh_dsa_sha2_128s,
} from '@noble/post-quantum/slh-dsa.js';
import type {Signer} from '@noble/post-quantum/utils.js';

import {createSignatureScheme, type SignatureScheme} from './scheme.js';

type Lengths = Pick<
  SignatureScheme,
  'publicKeyLength' | 'secretKeyLength' | 'seedLength' | 'signatureLength'
>;

/**
 * Adapt a `@noble/post-quantum` signer. Signing uses the signer's defaults:
 * fresh randomness in every signature and, where the algorithm has one, an
 * empty context string.
 */
function fromNoble(
  name: string,
  signer: Signer,
  lengths: Lengths,
): SignatureScheme {
  return createSignatureScheme({
    name,
    ...lengths,
    deriveKeyPair: seed => signer.keygen(seed),
    sign: (message, secretKey) => signer.sign(message, secretKey),
    verify: (signature, message, publicKey) =>
      signer.verify(signature, message, publicKey),
  });
}

/**
 * Falcon-512, a lattice-based scheme with the smallest signatures of the
 * post-quantum schemes here. Signatures use the padded encoding, which is
 * always 666 bytes.
 *
 * This is Falcon as submitted to NIST round 3, not FN-DSA (FIPS 206), which
 * is not final and is expected to be incompatible.
 */
export const FALCON_512 = /* @__PURE__ */ fromNoble(
  'falcon-512',
  falcon512padded,
  {
    publicKeyLength: 897,
    secretKeyLength: 1281,
    seedLength: 48,
    signatureLength: 666,
  },
);

/** ML-DSA-44 (FIPS 204), a lattice-based scheme. */
export const ML_DSA_44 = /* @__PURE__ */ fromNoble('ml-dsa-44', ml_dsa44, {
  publicKeyLength: 1312,
  secretKeyLength: 2560,
  seedLength: 32,
  signatureLength: 2420,
});

/**
 * SLH-DSA-SHA2-128s (FIPS 205), a hash-based scheme tuned for small
 * signatures. Signing takes on the order of a second.
 */
export const SLH_DSA_SHA2_128S = /* @__PURE__ */ fromNoble(
  'slh-dsa-sha2-128s',
  slh_dsa_sha2_128s,
  {
    publicKeyLength: 32,
    secretKeyLength: 64,
    seedLength: 48,
    signatureLength: 7856,
  },
);

/**
 * SLH-DSA-SHA2-128f (FIPS 205), a hash-based scheme tuned for fast signing
 * at more than twice the signature size of {@link SLH_DSA_SHA2_128S}.
 */
export const SLH_DSA_SHA2_128F = /* @__PURE__ */ fromNoble(
  'slh-dsa-sha2-128f',
  slh_dsa_sha2_128f,
  {
    publicKeyLength: 32,
    secretKeyLength: 64,
    seedLength: 48,
    signatureLength: 17088,
  },
);
