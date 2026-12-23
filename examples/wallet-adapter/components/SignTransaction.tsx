'use client';

import {getBase58Decoder} from '@solana/kit';
import {useConnection, useWallet} from '@solana/wallet-adapter';
import {Transaction} from '@solana/web3.js';

import {ActionButton} from './ActionButton';
import {useNotify} from './Notifications';
import {selfTransferInstruction} from './selfTransfer';
import {supportsTransactionVersion} from './transactionVersion';

export function SignTransaction() {
  const {connection} = useConnection();
  const {publicKey, signTransaction, supportedTransactionVersions} =
    useWallet();
  const notify = useNotify();
  const supported = supportsTransactionVersion(
    supportedTransactionVersions,
    'legacy',
  );

  const onClick = async () => {
    try {
      if (!publicKey) throw new Error('Wallet not connected!');
      if (!signTransaction)
        throw new Error('Wallet does not support transaction signing!');
      if (!supported)
        throw new Error("Wallet doesn't support legacy transactions!");

      const {blockhash} = await connection.getLatestBlockhash();
      const transaction = await signTransaction(
        new Transaction({feePayer: publicKey, recentBlockhash: blockhash}).add(
          selfTransferInstruction(publicKey),
        ),
      );
      if (!transaction.signature) throw new Error('Transaction not signed!');

      const signature = getBase58Decoder().decode(transaction.signature);
      if (!(await transaction.verifySignatures()))
        throw new Error(`Transaction signature invalid! ${signature}`);
      notify('success', `Transaction signature valid! ${signature}`);
    } catch (error) {
      notify(
        'error',
        `Transaction signing failed! ${(error as Error).message}`,
      );
    }
  };

  return (
    <ActionButton
      onClick={onClick}
      disabled={!publicKey}
      unsupported={!!publicKey && !(signTransaction && supported)}
    >
      Sign Transaction
    </ActionButton>
  );
}
