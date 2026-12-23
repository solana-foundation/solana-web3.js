/**
 * Verification of `solana:signOffchainMessage` outputs, as specified by a draft of the Solana
 * Wallet Standard (https://github.com/amilz/wallet-standard/pull/1). The types and helpers are
 * mirrored here until `@solana/wallet-standard-features` and `@solana/wallet-standard-util` export
 * them and replace this file.
 */
import {ml_dsa44} from '@noble/post-quantum/ml-dsa.js';
import {
  bytesEqual,
  getAddressDecoder,
  getPublicKeyFromAddress,
  isOffCurveAddress,
  signatureBytes,
  verifySignature,
  type Address,
  type ReadonlyUint8Array,
} from '@solana/kit';
import type {SolanaSignMessageInput} from '@solana/wallet-standard-features';

import {SolanaTypedSigner, type SolanaSignatureScheme} from './typed-signer.js';

/**
 * Offchain message version.
 *
 * - `1` requires signatures from Ed25519 signers only.
 * - `2` allows signers of any signature scheme, identified by their addresses.
 */
export type SolanaOffchainMessageVersion = 1 | 2;

/** Input for signing an offchain message. */
export interface SolanaSignOffchainMessageInput {
  /** Account to sign with. Its 32-byte address must appear in `requiredSigners`. */
  readonly account: SolanaSignMessageInput['account'];

  /** Message body, encoded as UTF-8 without normalization. */
  readonly message: string;

  /** Offchain message version. A version 2 `message` must not be empty. */
  readonly messageVersion: SolanaOffchainMessageVersion;

  /** One to 255 distinct 32-byte signer addresses, in any order. */
  readonly requiredSigners: readonly ReadonlyUint8Array[];
}

/** Output of signing an offchain message. */
export interface SolanaSignOffchainMessageOutput {
  /** Preamble and body bytes that the wallet constructed and signed. */
  readonly signedOffchainMessage: ReadonlyUint8Array;

  /** Message signature, in the scheme given by the signature type. */
  readonly signature: ReadonlyUint8Array;

  /** Signature scheme of the signature. Only a version 1 output may omit it, for Ed25519. */
  readonly signatureType?: SolanaSignatureScheme;
}

const encoder = new TextEncoder();
const signingDomain = new Uint8Array([
  0xff,
  ...encoder.encode('solana offchain'),
]);

// Reads the internal type of a typed array of any realm, which a prototype or a `Proxy` can't fake.
const getTypedArrayName = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype) as object,
  Symbol.toStringTag,
)!.get!;

/**
 * @internal Copy bytes provided by a wallet, so that the bytes checked are the bytes verified, or
 * return `null` if they aren't a `Uint8Array`. No code of the wallet runs.
 */
export function copyBytes(bytes: unknown) {
  // The constructor reads the storage of a typed array, not its iterator.
  return getTypedArrayName.call(bytes) === 'Uint8Array'
    ? new Uint8Array(bytes as Uint8Array)
    : null;
}

async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < a.length; i++) {
    const difference = a[i]! - b[i]!;
    if (difference) return difference;
  }
  return 0;
}

/**
 * Verify one wallet signature against the requested message, version, signer set and account.
 * For an account listing `solana:typedSigner`, pass the result of `getTypedSigner(account.address)`.
 * For a message with several signers, verify a separate output for every required address.
 *
 * The result is about `account.address` as read during the call, so a caller counting several
 * required signers should pass a plain snapshot of each account rather than a live wallet object.
 */
export async function verifySignOffchainMessage(
  input: SolanaSignOffchainMessageInput,
  output: SolanaSignOffchainMessageOutput,
  typedSigner?: SolanaTypedSigner,
): Promise<boolean> {
  try {
    const {account, message, messageVersion, requiredSigners} = input;
    const signed = copyBytes(output.signedOffchainMessage);
    if (!signed || typeof message !== 'string') return false;
    // In Unicode mode the range matches only unpaired surrogates, which would be encoded as U+FFFD.
    if (/[\uD800-\uDFFF]/u.test(message)) return false;
    if (messageVersion === 2 && !message) return false;

    const {address, features, publicKey} = account;
    const content = getOffchainMessageContent(
      signed,
      messageVersion,
      address,
      requiredSigners,
    );
    return (
      !!content &&
      bytesEqual(content, encoder.encode(message)) &&
      (await verifyOffchainSignature(
        {address, features, publicKey},
        signed,
        output,
        typedSigner,
      ))
    );
  } catch {
    return false;
  }
}

/**
 * @internal Verify a signature over a message whose preamble, signer membership and content the
 * caller has checked. `signed` must not change while the verification is pending.
 */
export async function verifyOffchainSignature(
  {
    address,
    features,
    publicKey,
  }: Pick<
    SolanaSignOffchainMessageInput['account'],
    'address' | 'features' | 'publicKey'
  >,
  signed: Uint8Array<ArrayBuffer>,
  {
    signature,
    signatureType,
  }: Pick<SolanaSignOffchainMessageOutput, 'signature' | 'signatureType'>,
  typedSigner?: SolanaTypedSigner,
): Promise<boolean> {
  const messageVersion = signed[signingDomain.length];
  const key = copyBytes(publicKey);
  const sig = copyBytes(signature);
  if (!key || !sig || !Array.isArray(features)) return false;

  if (features.includes(SolanaTypedSigner) !== !!typedSigner) return false;
  if (typedSigner) {
    const signerKey = copyBytes(typedSigner.publicKey);
    if (
      typedSigner.address !== address ||
      !signerKey ||
      !bytesEqual(signerKey, key)
    ) {
      return false;
    }
  }

  const scheme =
    signatureType === undefined && messageVersion === 1
      ? 'ed25519'
      : signatureType;
  if (scheme !== (typedSigner ? typedSigner.signatureScheme : 'ed25519'))
    return false;

  if (scheme === 'ed25519') {
    if (
      sig.length !== 64 ||
      key.length !== 32 ||
      getAddressDecoder().decode(key) !== address
    ) {
      return false;
    }
    // Kit rejects small-order points, which not every Web Crypto implementation does.
    return await verifySignature(
      await getPublicKeyFromAddress(address as Address),
      signatureBytes(sig),
      signed,
    );
  }

  if (
    scheme !== 'ml-dsa-44' ||
    messageVersion !== 2 ||
    !typedSigner ||
    !('bump' in typedSigner)
  ) {
    return false;
  }
  const {bump} = typedSigner;
  if (!Number.isInteger(bump) || bump < 0 || bump > 255) return false;
  // `ml_dsa44.verify` throws on other lengths.
  if (
    key.length !== ml_dsa44.lengths.publicKey ||
    sig.length !== ml_dsa44.lengths.signature
  ) {
    return false;
  }

  // Any bump that derives the address is valid, not only the canonical one.
  const signerAddress = await sha256(
    new Uint8Array([
      ...encoder.encode('typed-signer'),
      0x01, // ML-DSA-44
      ...(await sha256(key)),
      bump,
      ...new Uint8Array(32), // System Program
      ...encoder.encode('ProgramDerivedAddress'),
    ]),
  );
  const derived = getAddressDecoder().decode(signerAddress);
  return (
    derived === address &&
    isOffCurveAddress(derived) &&
    ml_dsa44.verify(sig, signed, key, {context: signerAddress})
  );
}

/**
 * @internal Return the message body only if the preamble matches the request and includes the
 * signing account.
 */
export function getOffchainMessageContent(
  signed: Uint8Array,
  version: number,
  address: string,
  requiredSigners: SolanaSignOffchainMessageInput['requiredSigners'],
): Uint8Array | null {
  if (version !== 1 && version !== 2) return null;
  if (!Array.isArray(requiredSigners)) return null;
  const count = requiredSigners.length;
  if (count < 1 || count > 255) return null;
  let offset = signingDomain.length;
  if (!bytesEqual(signed.subarray(0, offset), signingDomain)) return null;
  if (signed[offset++] !== version || signed[offset++] !== count) return null;

  const signers: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const bytes = copyBytes(requiredSigners[i]);
    if (bytes?.length !== 32) return null;
    signers.push(bytes);
  }
  const decoder = getAddressDecoder();
  if (!signers.some(signer => decoder.decode(signer) === address)) return null;
  signers.sort(compareBytes);
  for (const [i, signer] of signers.entries()) {
    if (i > 0 && bytesEqual(signer, signers[i - 1]!)) return null;
    if (!bytesEqual(signed.subarray(offset, offset + 32), signer)) return null;
    offset += 32;
  }
  return signed.subarray(offset);
}
