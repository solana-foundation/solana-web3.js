/**
 * A public key and the secret key that signs for it, both in the byte
 * encoding of the {@link SignatureScheme} that produced them.
 */
export type SignatureSchemeKeyPair = Readonly<{
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}>;

/**
 * A digital signature algorithm with fixed-length keys and signatures whose
 * secret key can sign any number of messages.
 *
 * Every scheme signs and verifies raw message bytes. How a signature is
 * carried on chain (transaction signature slot, instruction data, account
 * data) is outside the scheme and left to the caller.
 *
 * One-time and stateful schemes (Winternitz, XMSS) do not fit this
 * interface, because their secret key changes with every signature.
 */
export interface SignatureScheme {
  /** Lower-case algorithm identifier, e.g. `ml-dsa-44`. */
  readonly name: string;
  /** Byte length of the seed a key pair is derived from. */
  readonly seedLength: number;
  /** Exact byte length of every encoded public key. */
  readonly publicKeyLength: number;
  /** Exact byte length of every encoded secret key. */
  readonly secretKeyLength: number;
  /** Exact byte length of every encoded signature. */
  readonly signatureLength: number;
  /**
   * Maximum byte length of the context string that {@link SignatureScheme.sign}
   * and {@link SignatureScheme.verify} accept, or zero for a scheme whose
   * standard defines no context string.
   */
  readonly maxContextLength: number;
  /**
   * Derive a key pair from `seed`, or from fresh random bytes when no seed
   * is given. The same seed always yields the same key pair.
   *
   * @throws if `seed` is not {@link SignatureScheme.seedLength} bytes.
   */
  generateKeyPair(seed?: Uint8Array): Promise<SignatureSchemeKeyPair>;
  /**
   * Sign `message` under the context string `context` (default: empty) and
   * return a signature of {@link SignatureScheme.signatureLength} bytes. The
   * signature verifies only under the same context.
   *
   * A scheme may mix fresh randomness into each signature, so two
   * signatures of the same message can differ. Check a signature with
   * {@link SignatureScheme.verify}, never by comparing it to another one.
   *
   * A secret key of the right length that is malformed or inconsistent
   * either throws or yields a signature that does not verify, depending on
   * the scheme.
   *
   * @throws if `secretKey` is not {@link SignatureScheme.secretKeyLength}
   * bytes or `context` is longer than
   * {@link SignatureScheme.maxContextLength} bytes.
   */
  sign(
    message: Uint8Array,
    secretKey: Uint8Array,
    context?: Uint8Array,
  ): Promise<Uint8Array>;
  /**
   * Resolve `true` only when `signature` is a valid signature of `message`
   * under `publicKey` and the context string `context` (default: empty).
   *
   * Resolves `false` for every other input, whatever its length or content.
   * Rejects only when the runtime cannot execute the algorithm at all.
   */
  verify(
    signature: Uint8Array,
    message: Uint8Array,
    publicKey: Uint8Array,
    context?: Uint8Array,
  ): Promise<boolean>;
}

/**
 * The algorithm-specific half of a {@link SignatureScheme}. Each function
 * receives private copies of its inputs, already checked against the
 * declared lengths, and `verify` must return `false` rather than throw for
 * malformed content. `sign` and `verify` receive an empty `context` unless
 * `maxContextLength` is greater than zero.
 */
export type SignatureSchemeImplementation = Readonly<{
  name: string;
  seedLength: number;
  publicKeyLength: number;
  secretKeyLength: number;
  signatureLength: number;
  maxContextLength: number;
  /** Deterministically derive a key pair from a seed of `seedLength` bytes. */
  deriveKeyPair(
    seed: Uint8Array,
  ): SignatureSchemeKeyPair | Promise<SignatureSchemeKeyPair>;
  sign(
    message: Uint8Array,
    secretKey: Uint8Array,
    context: Uint8Array,
  ): Uint8Array | Promise<Uint8Array>;
  verify(
    signature: Uint8Array,
    message: Uint8Array,
    publicKey: Uint8Array,
    context: Uint8Array,
  ): boolean | Promise<boolean>;
}>;

/**
 * Build a {@link SignatureScheme} from an algorithm implementation.
 *
 * The returned scheme owns everything that is the same for every algorithm:
 * seed generation, length checks on inputs and outputs, and copying buffers
 * on the way in and out so that neither side can observe or alter the
 * other's memory.
 */
export function createSignatureScheme(
  implementation: SignatureSchemeImplementation,
): SignatureScheme {
  const {
    name,
    seedLength,
    publicKeyLength,
    secretKeyLength,
    signatureLength,
    maxContextLength,
  } = implementation;

  const copyOfLength = (
    label: string,
    bytes: Uint8Array,
    expected: number,
  ): Uint8Array => {
    const copy = Uint8Array.from(bytes);
    if (copy.length !== expected) {
      throw new Error(
        `${name} ${label} must be ${expected} bytes but received ${copy.length} bytes`,
      );
    }
    return copy;
  };

  return Object.freeze({
    async generateKeyPair(seed?: Uint8Array) {
      const seedBytes =
        seed === undefined
          ? globalThis.crypto.getRandomValues(new Uint8Array(seedLength))
          : copyOfLength('seed', seed, seedLength);
      const keyPair = await implementation.deriveKeyPair(seedBytes);
      return {
        publicKey: copyOfLength(
          'public key',
          keyPair.publicKey,
          publicKeyLength,
        ),
        secretKey: copyOfLength(
          'secret key',
          keyPair.secretKey,
          secretKeyLength,
        ),
      };
    },
    maxContextLength,
    name,
    publicKeyLength,
    secretKeyLength,
    seedLength,
    async sign(
      message: Uint8Array,
      secretKey: Uint8Array,
      context: Uint8Array = new Uint8Array(0),
    ) {
      if (context.length > maxContextLength) {
        throw new Error(
          `${name} context must be at most ${maxContextLength} bytes but received ${context.length} bytes`,
        );
      }
      const signature = await implementation.sign(
        Uint8Array.from(message),
        copyOfLength('secret key', secretKey, secretKeyLength),
        Uint8Array.from(context),
      );
      return copyOfLength('signature', signature, signatureLength);
    },
    signatureLength,
    async verify(
      signature: Uint8Array,
      message: Uint8Array,
      publicKey: Uint8Array,
      context: Uint8Array = new Uint8Array(0),
    ) {
      if (
        signature.length !== signatureLength ||
        publicKey.length !== publicKeyLength ||
        context.length > maxContextLength
      ) {
        return false;
      }
      return await implementation.verify(
        Uint8Array.from(signature),
        Uint8Array.from(message),
        Uint8Array.from(publicKey),
        Uint8Array.from(context),
      );
    },
  });
}
