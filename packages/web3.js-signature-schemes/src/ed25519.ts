import {Keypair, PublicKey} from '@solana/web3.js';

import {createSignatureScheme} from './scheme.js';

/**
 * Ed25519 (RFC 8032), the scheme of Solana's transaction signatures.
 *
 * The secret key is the 64-byte form used by `Keypair.secretKey`: the
 * 32-byte seed followed by the 32-byte public key.
 */
export const ED25519 = /* @__PURE__ */ createSignatureScheme({
  async deriveKeyPair(seed) {
    const keypair = await Keypair.fromSeed(seed);
    return {
      publicKey: keypair.publicKey.toBytes(),
      secretKey: keypair.secretKey,
    };
  },
  maxContextLength: 0,
  name: 'ed25519',
  publicKeyLength: 32,
  secretKeyLength: 64,
  seedLength: 32,
  async sign(message, secretKey) {
    const keypair = await Keypair.fromSecretKey(secretKey);
    return await keypair.signBytes(message);
  },
  signatureLength: 64,
  verify: async (signature, message, publicKey) =>
    PublicKey.isOnCurve(publicKey) &&
    (await new PublicKey(publicKey).verifySignature(signature, message)),
});
