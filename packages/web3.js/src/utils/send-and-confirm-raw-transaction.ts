import {stringifyJsonWithBigInts} from '@solana/rpc-spec-types';

import {
  BlockheightBasedTransactionConfirmationStrategy,
  Connection,
  DurableNonceTransactionConfirmationStrategy,
  TransactionConfirmationStrategy,
} from '../connection';
import type {ConfirmOptions} from '../connection';
import {SendTransactionError} from '../errors';
import type {TransactionId, TransactionSignature} from '../transaction';

/**
 * Send and confirm a raw transaction
 *
 * If `commitment` option is not specified, falls back to the connection's
 * commitment, then to 'finalized'.
 *
 * Confirmation can stay pending indefinitely while expiry polls keep failing
 * and no signature notification arrives. Pass
 * `confirmationStrategy.abortSignal` to bound the wait. Aborting does not
 * cancel the transaction, which can still land. See
 * {@link Connection.confirmTransaction}.
 *
 * @param {Connection} connection
 * @param {Uint8Array | Array<number>} rawTransaction
 * @param {TransactionConfirmationStrategy} confirmationStrategy
 * @param {ConfirmOptions} [options]
 * @returns {Promise<TransactionSignature | TransactionId>} The transaction's
 *   signature, or its {@link TransactionId} if it is a v2 transaction
 */
export async function sendAndConfirmRawTransaction(
  connection: Connection,
  rawTransaction: Uint8Array | Array<number>,
  confirmationStrategy: TransactionConfirmationStrategy,
  options?: ConfirmOptions,
): Promise<TransactionSignature | TransactionId>;

/**
 * @deprecated Calling `sendAndConfirmRawTransaction()` without a `confirmationStrategy`
 * is no longer supported and will be removed in a future version.
 */

export async function sendAndConfirmRawTransaction(
  connection: Connection,
  rawTransaction: Uint8Array | Array<number>,
  options?: ConfirmOptions,
): Promise<TransactionSignature | TransactionId>;

export async function sendAndConfirmRawTransaction(
  connection: Connection,
  rawTransaction: Uint8Array | Array<number>,
  confirmationStrategyOrConfirmOptions:
    | TransactionConfirmationStrategy
    | ConfirmOptions
    | undefined,
  maybeConfirmOptions?: ConfirmOptions,
): Promise<TransactionSignature | TransactionId> {
  let confirmationStrategy: TransactionConfirmationStrategy | undefined;
  let options: ConfirmOptions | undefined;
  if (
    confirmationStrategyOrConfirmOptions &&
    'lastValidBlockHeight' in confirmationStrategyOrConfirmOptions
  ) {
    confirmationStrategy =
      confirmationStrategyOrConfirmOptions as BlockheightBasedTransactionConfirmationStrategy;
    options = maybeConfirmOptions;
  } else if (
    confirmationStrategyOrConfirmOptions &&
    'nonceValue' in confirmationStrategyOrConfirmOptions
  ) {
    confirmationStrategy =
      confirmationStrategyOrConfirmOptions as DurableNonceTransactionConfirmationStrategy;
    options = maybeConfirmOptions;
  } else {
    options = confirmationStrategyOrConfirmOptions as
      | ConfirmOptions
      | undefined;
  }
  const sendOptions = options && {
    skipPreflight: options.skipPreflight,
    preflightCommitment: options.preflightCommitment || options.commitment,
    maxRetries: options.maxRetries,
    minContextSlot: options.minContextSlot,
  };
  const commitment =
    options?.commitment ?? connection.commitment ?? 'finalized';

  const signature = await connection.sendRawTransaction(
    rawTransaction,
    sendOptions,
  );

  const confirmationPromise = confirmationStrategy
    ? connection.confirmTransaction(confirmationStrategy, commitment)
    : connection.confirmTransaction(signature, commitment);
  const status = (await confirmationPromise).value;

  if (status.err) {
    throw new SendTransactionError({
      action: 'send',
      signature: signature,
      transactionMessage: `Status: (${stringifyJsonWithBigInts(status)})`,
    });
  }

  return signature;
}
