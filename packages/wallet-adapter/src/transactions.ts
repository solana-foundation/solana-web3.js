import type {Transaction as KitTransaction} from '@solana/kit';
import {
  bytesEqual,
  getBase16Decoder,
  getTransactionCodec,
  signatureBytes,
} from '@solana/kit';
import {
  SystemInstruction,
  SystemProgram,
  Transaction,
  VersionedTransaction,
  type SerializableTransactionV2,
  type TransactionId,
} from '@solana/web3.js';

import type {WalletTransaction} from './types.js';

const transactionCodec = getTransactionCodec();
type SignKitTransactions = (
  transactions: readonly KitTransaction[],
) => Promise<readonly KitTransaction[]>;

/** `true` when the transaction is a `VersionedTransaction` rather than a legacy `Transaction`. */
export function isVersionedTransaction(
  transaction: WalletTransaction,
): transaction is VersionedTransaction {
  return 'version' in transaction && transaction.version !== 2;
}

/**
 * `true` when the transaction is a v2 transaction. Only the experimental build of
 * `@solana/web3.js` has a class for one, so its version identifies it.
 */
export function isTransactionV2(
  transaction: WalletTransaction,
): transaction is SerializableTransactionV2 {
  return 'version' in transaction && transaction.version === 2;
}

/** The wire bytes of a `@solana/web3.js` transaction, signed or not. */
export function serializeTransaction(
  transaction: WalletTransaction,
): Promise<Uint8Array> {
  if (isTransactionV2(transaction))
    return Promise.resolve(
      transaction.serialize({requireAllSignatures: false}),
    );
  return isVersionedTransaction(transaction)
    ? Promise.resolve(transaction.serialize())
    : transaction.serialize({
        requireAllSignatures: false,
        verifySignatures: false,
      });
}

/** A wallet may switch a blockhash lifetime to a durable nonce, making the block-height expiry meaningless. */
function advancesNonce(
  instruction: Transaction['instructions'][number] | undefined,
): boolean {
  return (
    instruction !== undefined &&
    instruction.programId.equals(SystemProgram.programId) &&
    SystemInstruction.decodeInstructionType(instruction) ===
      'AdvanceNonceAccount'
  );
}

/** A parser of wire bytes into the class of a v2 transaction, with the size limit of the transaction. */
function transactionV2Parser(transaction: SerializableTransactionV2) {
  const {constructor, sizeLimit} = transaction as unknown as {
    constructor: {
      from?: (
        bytes: Uint8Array,
        options: {sizeLimit: unknown},
      ) => Promise<SerializableTransactionV2>;
    };
    sizeLimit?: unknown;
  };
  if (typeof constructor.from !== 'function')
    throw new Error(
      'The class of a v2 transaction needs a static `from` that parses the signed transaction.',
    );
  return (bytes: Uint8Array) => constructor.from!(bytes, {sizeLimit});
}

/** Sign `@solana/web3.js` transactions, returning new transactions of the same class as the inputs. */
export async function signTransactionsWithKit<T extends WalletTransaction>(
  sign: SignKitTransactions,
  transactions: readonly T[],
): Promise<T[]> {
  // Found before signing, so a class that cannot parse the result fails before the wallet is asked.
  const v2Parsers = transactions.map(transaction =>
    isTransactionV2(transaction) ? transactionV2Parser(transaction) : undefined,
  );
  const wireBytes = await Promise.all(transactions.map(serializeTransaction));
  const signed = await sign(
    wireBytes.map(bytes => transactionCodec.decode(bytes)),
  );
  // Kit's signer maps outputs by position and never checks their count.
  if (signed.length !== transactions.length)
    throw new Error('Expected one signed transaction per input.');
  const results = transactions.map(async (transaction, i): Promise<T> => {
    const bytes = transactionCodec.encode(signed[i]!) as Uint8Array;
    if (isTransactionV2(transaction)) return (await v2Parsers[i]!(bytes)) as T;
    if (isVersionedTransaction(transaction))
      return VersionedTransaction.deserialize(bytes) as T;
    const result = Transaction.from(bytes);
    // Wire bytes carry no client-side lifetime bookkeeping; keep it while the lifetime is unchanged.
    if (transaction.nonceInfo) {
      const {nonce, nonceInstruction} = transaction.nonceInfo;
      const first = result.instructions[0];
      if (
        result.recentBlockhash === nonce &&
        first?.programId.equals(nonceInstruction.programId) &&
        bytesEqual(first.data, nonceInstruction.data) &&
        first.keys[0]?.pubkey.equals(nonceInstruction.keys[0]!.pubkey)
      ) {
        result.nonceInfo = {nonce, nonceInstruction: first};
        result.minNonceContextSlot = transaction.minNonceContextSlot;
      }
    } else if (
      result.recentBlockhash === transaction.recentBlockhash &&
      !advancesNonce(result.instructions[0])
    ) {
      result.lastValidBlockHeight = transaction.lastValidBlockHeight;
    }
    return result as T;
  });
  return await Promise.all(results);
}

function messageBytes(transaction: WalletTransaction): Uint8Array {
  return isVersionedTransaction(transaction)
    ? transaction.message.serialize()
    : transaction.serializeMessage();
}

function isPresent(signature: Uint8Array | null): signature is Uint8Array {
  return signature !== null && signature.some(byte => byte !== 0);
}

function presentSignatures(
  transaction: WalletTransaction,
): Map<string, Uint8Array> {
  const entries: [string, Uint8Array | null][] = isTransactionV2(transaction)
    ? Object.entries(
        transactionCodec.decode(
          transaction.serialize({requireAllSignatures: false}),
        ).signatures,
      )
    : isVersionedTransaction(transaction)
      ? transaction.message.staticAccountKeys
          .slice(0, transaction.signatures.length)
          .map((key, index) => [key.toBase58(), transaction.signatures[index]!])
      : transaction.signatures.map(({publicKey, signature}) => [
          publicKey.toBase58(),
          signature,
        ]);
  return new Map(
    entries.filter((entry): entry is [string, Uint8Array] =>
      isPresent(entry[1]),
    ),
  );
}

/**
 * What the caller authorized by handing a transaction to the wallet: its message, and the
 * signatures it carries besides the wallet's own.
 */
export function callerAuthorization(
  transaction: WalletTransaction,
  walletAddress: string,
) {
  // Serializing the message of a legacy transaction drops its signatures if its signers have changed.
  const message = messageBytes(transaction);
  const signatures = presentSignatures(transaction);
  signatures.delete(walletAddress);
  return {message, signatures};
}

/**
 * Assert that every signature the caller applied before handing a transaction to the wallet
 * survived the wallet's signing pass.
 *
 * Wallet Standard allows a wallet to return a modified transaction. Any modification invalidates
 * signatures the caller already applied, whether they came from the `signers` option or from a
 * transaction that arrived pre-signed, and a wallet could otherwise return an output that no longer
 * requires them at all. The submission path therefore refuses outputs that do not carry the exact
 * message and signatures the caller authorized. Capture that authorization before the wallet is
 * asked to sign, because the caller can change the transaction while the request is pending. The
 * wallet's own signature is exempt because the wallet is expected to produce or replace it.
 */
export function assertCallerSignaturesPreserved(
  {message, signatures}: ReturnType<typeof callerAuthorization>,
  signed: WalletTransaction,
): void {
  if (!signatures.size) return;
  if (!bytesEqual(message, messageBytes(signed))) {
    throw new Error(
      'The wallet modified a transaction that carries additional signatures.',
    );
  }
  const after = presentSignatures(signed);
  for (const [address, signature] of signatures) {
    const preserved = after.get(address);
    if (!preserved || !bytesEqual(signature, preserved)) {
      throw new Error(`The wallet dropped the signature of ${address}.`);
    }
  }
}

/**
 * The ID of a v2 transaction as hex, from the output of `solana:signAndSendTransaction`: the 32 bytes
 * of the ID followed by 32 bytes of `0xff`, which pad it to the length of a signature.
 */
export function transactionIdFromOutput(output: Uint8Array): TransactionId {
  const bytes = signatureBytes(output);
  if (bytes.subarray(32).some(byte => byte !== 0xff))
    throw new Error(
      'The wallet returned an invalid v2 transaction ID. It may already have submitted the transaction.',
    );
  return getBase16Decoder().decode(bytes.subarray(0, 32));
}
