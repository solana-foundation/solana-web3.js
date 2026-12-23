'use client';

import {getBase58Decoder} from '@solana/kit';
import {useWallet} from '@solana/wallet-adapter';

import {ActionButton} from './ActionButton';
import {useNotify} from './Notifications';

export function SignOffchainMessage() {
  const {publicKey, signOffchainMessage, typedSigner} = useWallet();
  const notify = useNotify();

  const onClick = async () => {
    try {
      if (!publicKey) throw new Error('Wallet not connected!');
      if (!signOffchainMessage)
        throw new Error('Wallet does not support offchain message signing!');

      notify('info', 'Waiting for the wallet to sign the offchain message…');
      const message = `${window.location.host} wants you to sign an offchain message.`;
      if (typedSigner?.signatureScheme === 'ml-dsa-44') {
        const {signature, signatureType} = await signOffchainMessage(message, {
          version: 2,
        });
        notify(
          'success',
          `Offchain message signature: ${signatureType}, ${signature.length} bytes`,
        );
        return;
      }
      const {signature, signedOffchainMessage} =
        await signOffchainMessage(message);

      if (!(await publicKey.verifySignature(signature, signedOffchainMessage)))
        throw new Error('Offchain message signature invalid!');
      notify(
        'success',
        `Offchain message signature: ${getBase58Decoder().decode(signature)}`,
      );
    } catch (error) {
      notify(
        'error',
        `Sign Offchain Message failed: ${(error as Error).message}`,
      );
    }
  };

  return (
    <ActionButton
      onClick={onClick}
      disabled={!publicKey}
      unsupported={!!publicKey && !signOffchainMessage}
    >
      Sign Offchain Message
    </ActionButton>
  );
}
