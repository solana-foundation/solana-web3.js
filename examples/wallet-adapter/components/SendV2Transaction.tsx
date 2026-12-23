'use client';

import {useConnection, useWallet} from '@solana/wallet-adapter';
import {TransactionV2} from '@solana/web3.js-transaction-v2';

import {ActionButton} from './ActionButton';
import {useNotify} from './Notifications';
import {selfTransferInstruction} from './selfTransfer';
import {supportsTransactionVersion} from './transactionVersion';

export function SendV2Transaction() {
  const {connection} = useConnection();
  const {publicKey, sendTransaction, supportedTransactionVersions} =
    useWallet();
  const notify = useNotify();
  const supported = supportsTransactionVersion(supportedTransactionVersions, 2);

  const onClick = async () => {
    let transactionId: string | undefined;
    try {
      if (!publicKey) throw new Error('Wallet not connected!');
      if (!supported)
        throw new Error("Wallet doesn't support v2 transactions!");

      const {
        context: {slot: minContextSlot},
        value: {blockhash, lastValidBlockHeight},
      } = await connection.getLatestBlockhashAndContext();

      // Like v1, v2 carries the compute budget in the message and resolves unset
      // limits to zero. These are generous static values; real applications
      // should size them with `transaction.estimateAndSetResourceLimits`.
      const transaction = new TransactionV2({
        feePayer: publicKey,
        recentBlockhash: blockhash,
      })
        .add(selfTransferInstruction(publicKey))
        .setComputeUnitLimit(50_000)
        .setLoadedAccountsDataSizeLimit(1024 * 1024)
        .setPriorityFeeLamports(1_000n);

      transactionId = await sendTransaction(transaction, connection, {
        minContextSlot,
      });

      const {value: status} = await connection.confirmTransaction({
        blockhash,
        lastValidBlockHeight,
        signature: transactionId,
      });
      if (status.err) throw new Error(JSON.stringify(status.err));
      notify('success', `Transaction successful! ${transactionId}`);
    } catch (error) {
      const sent = transactionId ? ` ${transactionId}` : '';
      notify('error', `Transaction failed!${sent} ${(error as Error).message}`);
    }
  };

  return (
    <ActionButton
      onClick={onClick}
      disabled={!publicKey}
      unsupported={!!publicKey && !supported}
    >
      Send V2 Transaction
    </ActionButton>
  );
}
