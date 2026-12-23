/**
 * The `solana:typedSigner` feature of a draft of the Solana Wallet Standard
 * (https://github.com/amilz/wallet-standard/pull/1), mirrored here until
 * `@solana/wallet-standard-features` exports it and replaces this file.
 */
import type {ReadonlyUint8Array} from '@solana/kit';

/**
 * Signature scheme of a signer, as defined by
 * [SIMD-0759](https://github.com/solana-foundation/solana-improvement-documents/pull/759).
 *
 * - `'ed25519'` is scheme `0x00`. The address of the signer is its public key.
 * - `'ml-dsa-44'` is scheme `0x01`. The address of the signer is derived from its public key.
 */
export type SolanaSignatureScheme = 'ed25519' | 'ml-dsa-44';

/** Name of the feature. */
export const SolanaTypedSigner = 'solana:typedSigner';

/**
 * `solana:typedSigner` is a feature that may be implemented by a Wallet Standard wallet to describe
 * its accounts as typed signers, signers with a signature scheme, as defined by
 * [SIMD-0759](https://github.com/solana-foundation/solana-improvement-documents/pull/759).
 *
 * An account that lists this feature in its `features` is a typed signer, and the wallet describes
 * it with `getTypedSigner`. An account that doesn't list it is an Ed25519 account only if its
 * `publicKey` is 32 bytes and encodes to its `address`. Any other account that doesn't list it must
 * not be used.
 */
export type SolanaTypedSignerFeature = {
  /** Name of the feature. */
  readonly [SolanaTypedSigner]: {
    /** Version of the feature API. */
    readonly version: SolanaTypedSignerVersion;

    /** Signature schemes of the accounts of this wallet. */
    readonly supportedSignatureSchemes: readonly SolanaSignatureScheme[];

    /**
     * Describe an account of this wallet as a typed signer.
     *
     * @param address Address of an account that lists the feature.
     *
     * @return The typed signer of the account, or `undefined` if no account of this wallet that
     * lists the feature has the address.
     */
    readonly getTypedSigner: SolanaGetTypedSignerMethod;
  };
};

/**
 * Version of the feature.
 * Version 1.0.0 is specified by the [draft](https://github.com/amilz/wallet-standard/pull/1).
 */
export type SolanaTypedSignerVersion = '1.0.0';

/** Describe an account of the wallet as a typed signer. */
export type SolanaGetTypedSignerMethod = (
  address: string,
) => SolanaTypedSigner | undefined;

/**
 * Typed signer, a signer with a signature scheme, as defined by
 * [SIMD-0759](https://github.com/solana-foundation/solana-improvement-documents/pull/759).
 *
 * The `address` of an Ed25519 signer is the encoding of its `publicKey`, and the signer has no bump.
 *
 * The `address` of a signer of any other scheme is not the encoding of its `publicKey`. The
 * `publicKey` is the public key of the signature scheme (1,312 bytes for ML-DSA-44), and the
 * `address` is the program derived address of the System Program for the seeds `"typed-signer"`,
 * the scheme identifier, the SHA-256 hash of the `publicKey`, and the `bump`. Such a signer can
 * only sign v2 transactions. Its typed signature carries the bump and the public key along with the
 * signature, and takes 3,734 bytes of the transaction for ML-DSA-44.
 */
export type SolanaTypedSigner =
  | SolanaEd25519TypedSigner
  | SolanaDerivedTypedSigner;

/** Typed signer whose signature scheme is Ed25519. */
export interface SolanaEd25519TypedSigner {
  /** Signature scheme of the signer. */
  readonly signatureScheme: 'ed25519';

  /** Address of the signer, the base58 encoding of its `publicKey`. */
  readonly address: string;

  /** Public key of the signer, 32 bytes. */
  readonly publicKey: ReadonlyUint8Array;
}

/** Typed signer whose address is derived from its public key. */
export interface SolanaDerivedTypedSigner {
  /** Signature scheme of the signer. */
  readonly signatureScheme: Exclude<SolanaSignatureScheme, 'ed25519'>;

  /** Address of the signer, the base58 encoding of its typed signer address. */
  readonly address: string;

  /** Public key of the signer, in the encoding of its signature scheme. */
  readonly publicKey: ReadonlyUint8Array;

  /** Bump used to derive the `address` of the signer, from 0 to 255. */
  readonly bump: number;
}
