import {ML_DSA_44_SIGNATURE_SCHEME} from '@solana/kit';
import {PublicKey, SystemProgram} from '@solana/web3.js';
import {ML_DSA_44} from '@solana/web3.js-signature-schemes';

const SEED_LENGTH = 32;
const KEY_DERIVATION_PREFIX = new TextEncoder().encode(
  'solana-ml-dsa-44-key-derive-v1',
);
const TYPED_SIGNER_SEED = new TextEncoder().encode('typed-signer');

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    Uint8Array.from(data),
  );
  return new Uint8Array(digest);
}

/**
 * The program derived address seeds of an ML-DSA-44 typed signer, without
 * its bump. The public key is hashed to fit the 32-byte seed length limit.
 */
async function getTypedSignerSeeds(
  mlDsaPublicKey: Uint8Array,
): Promise<Uint8Array[]> {
  return [
    TYPED_SIGNER_SEED,
    Uint8Array.of(ML_DSA_44_SIGNATURE_SCHEME),
    await sha256(mlDsaPublicKey),
  ];
}

/**
 * Derives the typed signer address that an ML-DSA-44 public key and bump
 * commit to: the System Program address derived from the seeds
 * `"typed-signer"`, `[0x01]`, `sha256(mlDsaPublicKey)` and `[bump]`.
 *
 * Throws when the derived address is on the Ed25519 curve, as validators
 * reject typed signer addresses that are.
 */
export async function createMlDsa44SignerAddress(
  mlDsaPublicKey: Uint8Array,
  bump: number,
): Promise<PublicKey> {
  if (mlDsaPublicKey.length !== ML_DSA_44.publicKeyLength) {
    throw new Error(
      `ML-DSA-44 public key must be ${ML_DSA_44.publicKeyLength} bytes but found ${mlDsaPublicKey.length}`,
    );
  }
  if (!Number.isInteger(bump) || bump < 0 || bump > 255) {
    throw new Error(
      `ML-DSA-44 bump must be an integer in [0, 255] but found ${bump}`,
    );
  }
  return await PublicKey.createProgramAddress(
    [...(await getTypedSignerSeeds(mlDsaPublicKey)), Uint8Array.of(bump)],
    SystemProgram.programId,
  );
}

/**
 * An ML-DSA-44 (FIPS 204) keypair that signs v2 transactions as a typed
 * signer (SIMD-0759).
 *
 * The account it signs for, {@link MlDsa44Keypair.signerAddress}, is a
 * 32-byte address derived from the 1,312-byte ML-DSA public key
 * ({@link MlDsa44Keypair.mlDsaPublicKey}) and {@link MlDsa44Keypair.bump}.
 * Fund and reference the signer address; the ML-DSA public key only travels
 * inside its typed signatures.
 */
export class MlDsa44Keypair {
  /** The 32-byte account address this keypair signs for. */
  readonly signerAddress: PublicKey;
  /** The canonical bump of {@link MlDsa44Keypair.signerAddress}. */
  readonly bump: number;
  readonly #seed: Uint8Array;
  readonly #mlDsaPublicKey: Uint8Array;
  readonly #mlDsaSecretKey: Uint8Array;

  private constructor(
    seed: Uint8Array,
    mlDsaPublicKey: Uint8Array,
    mlDsaSecretKey: Uint8Array,
    signerAddress: PublicKey,
    bump: number,
  ) {
    this.#seed = seed;
    this.#mlDsaPublicKey = mlDsaPublicKey;
    this.#mlDsaSecretKey = mlDsaSecretKey;
    this.signerAddress = signerAddress;
    this.bump = bump;
  }

  /** Generate a keypair from a random 32-byte seed. */
  static async generate(): Promise<MlDsa44Keypair> {
    const seed = new Uint8Array(SEED_LENGTH);
    globalThis.crypto.getRandomValues(seed);
    return await MlDsa44Keypair.fromSeed(seed);
  }

  /**
   * Derive a keypair from a 32-byte secret seed with the derivation that
   * SIMD-0759 recommends to wallets, so a seed restores the same signer
   * address in any wallet that follows it:
   *
   * ```text
   * xi = sha256("solana-ml-dsa-44-key-derive-v1" || seed)
   * (public_key, private_key) = ML-DSA.KeyGen_internal(xi)
   * ```
   *
   * The signer address uses the canonical bump, the one
   * `PublicKey.findProgramAddress` returns.
   */
  static async fromSeed(seed: Uint8Array): Promise<MlDsa44Keypair> {
    if (seed.length !== SEED_LENGTH) {
      throw new Error(
        `ML-DSA-44 seed must be ${SEED_LENGTH} bytes but found ${seed.length}`,
      );
    }
    const seedBytes = Uint8Array.from(seed);
    const xi = await sha256(
      Uint8Array.from([...KEY_DERIVATION_PREFIX, ...seedBytes]),
    );
    const {publicKey, secretKey} = await ML_DSA_44.generateKeyPair(xi);
    const [signerAddress, bump] = await PublicKey.findProgramAddress(
      await getTypedSignerSeeds(publicKey),
      SystemProgram.programId,
    );
    return new MlDsa44Keypair(
      seedBytes,
      publicKey,
      secretKey,
      signerAddress,
      bump,
    );
  }

  /** The 1,312-byte ML-DSA-44 public key. This is not an account address. */
  get mlDsaPublicKey(): Uint8Array {
    return Uint8Array.from(this.#mlDsaPublicKey);
  }

  /** The 32-byte secret seed, which {@link MlDsa44Keypair.fromSeed} restores. */
  get seed(): Uint8Array {
    return Uint8Array.from(this.#seed);
  }

  /**
   * Sign `message` with ML-DSA.Sign as SIMD-0759 requires: the pure variant
   * with the 32 bytes of {@link MlDsa44Keypair.signerAddress} as its context
   * string. Signing is hedged, so each call returns a different 2,420-byte
   * signature.
   */
  async signBytes(message: Uint8Array): Promise<Uint8Array> {
    return await ML_DSA_44.sign(
      message,
      this.#mlDsaSecretKey,
      this.signerAddress.toBytes(),
    );
  }
}
