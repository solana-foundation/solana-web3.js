import {
  assertOffchainMessageV1Equal,
  bytesEqual,
  getAddressEncoder,
  getOffchainMessageV1Decoder,
  getOffchainMessageV1Encoder,
  signatureBytes,
  verifyOffchainMessageEnvelope,
  type Address,
  type OffchainMessageBytes,
} from '@solana/kit';
import type {
  SolanaSignInInput,
  SolanaSignInOutput,
} from '@solana/wallet-standard-features';
import {
  deriveSignInMessageText,
  verifySignIn as verifyPlainSignIn,
} from '@solana/wallet-standard-util';

import {
  copyBytes,
  getOffchainMessageContent,
  verifyOffchainSignature,
} from './offchain-message.js';
import type {SolanaTypedSigner} from './typed-signer.js';
import type {SignInV2Input, SignInV2Output} from './types.js';

/**
 * Verifies a Sign In With Solana output against the input that produced it, whether the wallet
 * signed the plain message text or wrapped it in a version 1 or 2 off-chain message.
 *
 * An input with `useOffchainMessage` is satisfied only by an off-chain message of the version it
 * asks for. An input without it accepts the plain text or a version 1 message.
 *
 * The signed message must reproduce every field of the input, name the connected account, and
 * carry a valid signature from that account. When `input.address` is set, the wallet must have
 * signed in with that account. For an account listing `solana:typedSigner`, pass the result of
 * `getTypedSigner(account.address)`.
 */
export async function verifySignIn(
  input: SolanaSignInInput | SignInV2Input,
  output: SolanaSignInOutput | SignInV2Output,
  typedSigner?: SolanaTypedSigner,
): Promise<boolean> {
  try {
    const {signatureType, signedMessageFormat} = output;
    const offchain = signedMessageFormat?.kind === 'offchainMessage';
    const version: number | undefined = offchain
      ? signedMessageFormat.messageVersion
      : undefined;
    const requested = input.useOffchainMessage;
    if (
      requested === undefined
        ? version === 2
        : version === undefined || requested?.messageVersion !== version
    ) {
      return false;
    }
    if (version === 2) {
      return await verifyVersion2SignIn(
        input,
        output as SignInV2Output,
        typedSigner,
      );
    }
    if (signatureType !== undefined && signatureType !== 'ed25519')
      return false;
    if (!offchain) {
      return verifyPlainSignIn(
        input as SolanaSignInInput,
        output as SolanaSignInOutput,
      );
    }
    if (version !== 1) return false;
    // Copies, so the bytes that are checked are the bytes that are verified.
    const signed = copyBytes(output.signedMessage);
    const signature = copyBytes(output.signature);
    if (!signed || !signature) return false;
    const address = output.account.address as Address;
    if (input.address && input.address !== address) return false;
    if (
      !bytesEqual(getAddressEncoder().encode(address), output.account.publicKey)
    ) {
      return false;
    }
    const content = signed as unknown as OffchainMessageBytes;
    const message = getOffchainMessageV1Decoder().decode(content);
    // Kit's UTF-8 decoder drops null bytes, so only the canonical encoding proves what was signed.
    if (!bytesEqual(getOffchainMessageV1Encoder().encode(message), content)) {
      return false;
    }
    const text = deriveSignInMessageText(
      {...input, address} as SolanaSignInInput,
      {
        ...(output as SolanaSignInOutput),
        signedMessage: new TextEncoder().encode(message.content),
      },
    );
    if (!text) return false;
    assertOffchainMessageV1Equal(message, {
      ...message,
      content: text,
      requiredSignatories: [{address}],
    });
    await verifyOffchainMessageEnvelope({
      content,
      signatures: {[address]: signatureBytes(signature)},
    });
    return true;
  } catch {
    return false;
  }
}

/** A version 2 off-chain message, the only kind that an account of any signature scheme signs. */
async function verifyVersion2SignIn(
  input: SolanaSignInInput | SignInV2Input,
  output: SignInV2Output,
  typedSigner?: SolanaTypedSigner,
): Promise<boolean> {
  const {address, features, publicKey} = output.account;
  if (input.address && input.address !== address) return false;
  const signed = copyBytes(output.signedMessage);
  if (!signed) return false;
  const content = getOffchainMessageContent(signed, 2, address, [
    getAddressEncoder().encode(address as Address),
  ]);
  if (!content) return false;
  const text = deriveSignInMessageText(
    {...input, address} as SolanaSignInInput,
    {
      account: output.account,
      signature: output.signature,
      signedMessage: content,
    },
  );
  return (
    !!text &&
    bytesEqual(content, new TextEncoder().encode(text)) &&
    (await verifyOffchainSignature(
      {address, features, publicKey},
      signed,
      output,
      typedSigner,
    ))
  );
}
