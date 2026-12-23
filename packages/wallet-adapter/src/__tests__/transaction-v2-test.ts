import {generateKeyPairSigner} from '@solana/kit';
import {createMlDsa44Signer, createTestWallet} from '@solana/test-wallet';
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  type Blockhash,
  type Connection,
  type SerializableTransactionV2,
} from '@solana/web3.js';
import {MlDsa44Keypair, TransactionV2} from '@solana/web3.js-transaction-v2';
import {afterEach, describe, expect, expectTypeOf, it, vi} from 'vitest';

import {
  isVersionedTransaction,
  type SolanaTypedSignerFeature,
} from '../core.js';
import {testController} from './helpers.js';

const BLOCKHASH = '11111111111111111111111111111111' as Blockhash;
const mlDsaSigner = await createMlDsa44Signer(new Uint8Array(32).fill(2));
const onCurveAddress = (await generateKeyPairSigner()).address;

type TestWalletOptions = NonNullable<Parameters<typeof createTestWallet>[0]>;

async function v2Wallet(options: TestWalletOptions = {}) {
  const {wallet} = await createTestWallet({
    features: [
      'standard:connect',
      'solana:signMessage',
      'solana:signTransaction',
      'solana:typedSigner',
    ],
    rpcUrl: 'http://rpc.test',
    signers: [mlDsaSigner],
    supportedTransactionVersions: [2],
    ...options,
  });
  const owner = testController(wallet);
  owner.select(wallet.name);
  return {owner, wallet};
}

async function connectedWallet(options?: TestWalletOptions) {
  const {owner, wallet} = await v2Wallet(options);
  await owner.connect();
  return {owner, payer: owner.getSnapshot().publicKey!, wallet};
}

const SIGN_AND_SEND: TestWalletOptions = {
  features: [
    'standard:connect',
    'solana:signAndSendTransaction',
    'solana:typedSigner',
  ],
};

function v2Transfer(payer: PublicKey, ...cosigners: PublicKey[]) {
  return new TransactionV2({feePayer: payer, recentBlockhash: BLOCKHASH}).add(
    ...[payer, ...cosigners].map(fromPubkey =>
      SystemProgram.transfer({fromPubkey, lamports: 1n, toPubkey: payer}),
    ),
  );
}

/** A connection that accepts a fully signed v2 transaction and returns its ID. */
function v2Connection() {
  const sendRawTransaction = vi.fn(async (bytes: Uint8Array) => {
    const transaction = await TransactionV2.from(bytes);
    if (!(await transaction.verifySignatures()))
      throw new Error('Signature verification failed');
    return transaction.id;
  });
  return {
    connection: {sendRawTransaction} as unknown as Connection,
    sendRawTransaction,
  };
}

function signaturesOf(transaction: TransactionV2) {
  return transaction.signatures.map(({signature}) => signature);
}

/** Replaces fields of the typed signers the wallet describes, or leaves them undescribed when `answer` returns `undefined`. */
function describeAs(
  wallet: Awaited<ReturnType<typeof v2Wallet>>['wallet'],
  answer: () => object | undefined,
) {
  const feature = wallet.features['solana:typedSigner']!;
  const {getTypedSigner} = feature;
  vi.spyOn(feature, 'getTypedSigner').mockImplementation(address => {
    const description = answer();
    return (
      description && ({...getTypedSigner(address), ...description} as never)
    );
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('typed signer accounts', () => {
  it('connects an ML-DSA-44 account under its signer address', async () => {
    const {owner, wallet} = await connectedWallet();
    const snapshot = owner.getSnapshot();
    expect(snapshot.publicKey!.toBase58()).toBe(mlDsaSigner.address);
    expect(snapshot.account!.publicKey).toEqual(mlDsaSigner.publicKey);
    expect(snapshot.typedSigner).toEqual({
      address: mlDsaSigner.address,
      bump: mlDsaSigner.bump,
      publicKey: mlDsaSigner.publicKey,
      signatureScheme: 'ml-dsa-44',
    });
    expect(snapshot.supportedTransactionVersions).toEqual(new Set([2]));
    expect(snapshot.signTransaction).toBeTypeOf('function');
    expect(snapshot.signMessage).toBeUndefined();

    const feature = wallet.features['solana:typedSigner']!;
    expectTypeOf(feature).toExtend<
      SolanaTypedSignerFeature['solana:typedSigner']
    >();
    expect(Object.isFrozen(snapshot.typedSigner)).toBe(true);
    expect(snapshot.typedSigner).not.toBe(
      feature.getTypedSigner(mlDsaSigner.address),
    );
  });

  it('keeps the snapshot and its typed signer while the account is unchanged', async () => {
    const {owner} = await connectedWallet();
    const snapshot = owner.getSnapshot();
    expect(owner.getSnapshot()).toBe(snapshot);
    owner.select(null);
    expect(owner.getSnapshot()).not.toBe(snapshot);
    expect(owner.getSnapshot().typedSigner).toBe(snapshot.typedSigner);
    await owner.disconnect();
    expect(owner.getSnapshot().typedSigner).toBeNull();
  });

  it('has no typed signer for an account that does not list the feature', async () => {
    const {owner} = await connectedWallet({
      features: ['standard:connect', 'solana:signTransaction'],
      signers: undefined,
    });
    expect(owner.getSnapshot()).toMatchObject({
      connected: true,
      typedSigner: null,
    });
  });

  it.each([
    ['is missing', () => undefined],
    ['has another address', () => ({address: BLOCKHASH})],
    ['has another public key', () => ({publicKey: new Uint8Array(1312)})],
    ['has the Ed25519 scheme', () => ({signatureScheme: 'ed25519'})],
    ['has an unknown scheme', () => ({signatureScheme: 'other'})],
    [
      'has an address that is not a Solana address',
      () => ({}),
      {address: 'bad address'},
    ],
    ['has a 32-byte key', () => ({}), {publicKey: new Uint8Array(32)}],
    ['has an on-curve address', () => ({}), {address: onCurveAddress}],
    [
      'throws',
      () => {
        throw new Error('Wallet failure');
      },
    ],
  ] as [string, () => object | undefined, object?][])(
    'never connects an ML-DSA-44 account whose description %s',
    async (_, answer, signerFields) => {
      const {owner, wallet} = await v2Wallet({
        signers: [{...mlDsaSigner, ...signerFields}],
      });
      describeAs(wallet, answer);
      await expect(owner.connect()).rejects.toMatchObject({
        name: 'WalletNotConnectedError',
      });
      expect(owner.getSnapshot().account).toBeNull();
    },
  );

  it.each([
    ['ML-DSA-44', 'an invalid bump', {bump: 256}],
    ['Ed25519', 'another address', {address: BLOCKHASH}],
    ['Ed25519', 'another public key', {publicKey: new Uint8Array(32)}],
    [
      'Ed25519',
      'the ML-DSA-44 scheme',
      {bump: 255, signatureScheme: 'ml-dsa-44'},
    ],
  ])(
    'refuses to use an %s account described with %s',
    async (scheme, _, description) => {
      const {owner, wallet} = await v2Wallet({
        signers: [
          scheme === 'Ed25519' ? await generateKeyPairSigner() : mlDsaSigner,
        ],
      });
      describeAs(wallet, () => description);
      const sign = vi.spyOn(
        wallet.features['solana:signTransaction']!,
        'signTransaction',
      );
      await owner.connect();
      const {publicKey, signTransaction, signAllTransactions, typedSigner} =
        owner.getSnapshot();
      expect(typedSigner).toBeNull();
      const transaction = v2Transfer(publicKey!);
      const {connection} = v2Connection();
      for (const operation of [
        signTransaction!(transaction),
        signAllTransactions!([transaction]),
        owner.sendTransaction(transaction, connection),
      ]) {
        await expect(operation).rejects.toMatchObject({
          name: 'WalletNotReadyError',
        });
      }
      expect(sign).not.toHaveBeenCalled();
    },
  );
});

describe('v2 transactions', () => {
  it('are not versioned transactions', () => {
    expect(isVersionedTransaction(v2Transfer(PublicKey.default))).toBe(false);
  });

  it('are signed into a new transaction of the same class and size limit', async () => {
    const {owner, payer} = await connectedWallet();
    const transaction = new TransactionV2({
      feePayer: payer,
      recentBlockhash: BLOCKHASH,
      sizeLimit: 4096,
    }).add(
      SystemProgram.transfer({
        fromPubkey: payer,
        lamports: 1n,
        toPubkey: payer,
      }),
    );
    const signed = await owner.getSnapshot().signTransaction!(transaction);
    expect(signed).toBeInstanceOf(TransactionV2);
    expect(signed).not.toBe(transaction);
    expect(await signed.verifySignatures()).toBe(true);
    expect(signed.id).toBe(transaction.id);
    expect(signed.sizeLimit).toBe(4096);
    expect(signaturesOf(transaction)).toEqual([null]);
  });

  it('are signed by an Ed25519 account next to a legacy transaction', async () => {
    const {owner, payer} = await connectedWallet({
      signers: [await generateKeyPairSigner()],
      supportedTransactionVersions: ['legacy', 2],
    });
    expect(owner.getSnapshot().typedSigner).toEqual({
      address: payer.toBase58(),
      publicKey: payer.toBytes(),
      signatureScheme: 'ed25519',
    });
    const legacy = new Transaction({
      feePayer: payer,
      recentBlockhash: BLOCKHASH,
    }).add(
      SystemProgram.transfer({
        fromPubkey: payer,
        lamports: 1n,
        toPubkey: payer,
      }),
    );
    const [signedV2, signedLegacy] = await owner.getSnapshot()
      .signAllTransactions!<TransactionV2 | Transaction>([
      v2Transfer(payer),
      legacy,
    ]);
    expect(signedV2).toBeInstanceOf(TransactionV2);
    expect(await signedV2!.verifySignatures()).toBe(true);
    expect(signedLegacy).toBeInstanceOf(Transaction);
    expect(await signedLegacy!.verifySignatures()).toBe(true);
  });

  it('are refused before signing when their class cannot parse the result', async () => {
    const {owner, payer, wallet} = await connectedWallet();
    const sign = vi.spyOn(
      wallet.features['solana:signTransaction']!,
      'signTransaction',
    );
    const transaction = v2Transfer(payer);
    const structural: SerializableTransactionV2 = {
      serialize: config => transaction.serialize(config),
      serializeMessage: () => transaction.serializeMessage(),
      version: 2,
    };
    await expect(
      owner.getSnapshot().signTransaction!(structural),
    ).rejects.toMatchObject({
      message: expect.stringContaining('static `from`'),
      name: 'WalletSignTransactionError',
    });
    expect(sign).not.toHaveBeenCalled();
  });

  it('are the only version an ML-DSA-44 account signs, and need the wallet to support them', async () => {
    const mlDsa = await connectedWallet();
    const legacy = new Transaction({
      feePayer: mlDsa.payer,
      recentBlockhash: BLOCKHASH,
    });
    const {connection, sendRawTransaction} = v2Connection();
    await expect(
      mlDsa.owner.sendTransaction(legacy, connection),
    ).rejects.toThrow('does not support transaction version legacy');
    const v0Wallet = await connectedWallet({
      name: 'V0 wallet',
      signers: undefined,
      supportedTransactionVersions: ['legacy', 0],
    });
    await expect(
      v0Wallet.owner.sendTransaction(v2Transfer(v0Wallet.payer), connection),
    ).rejects.toThrow('does not support transaction version 2');
    expect(sendRawTransaction).not.toHaveBeenCalled();
  });

  it('are sent through the connection by a wallet that only signs', async () => {
    const {owner, payer} = await connectedWallet();
    const {connection, sendRawTransaction} = v2Connection();
    const transaction = v2Transfer(payer);
    expect(
      await owner.sendTransaction(transaction, connection, {
        skipPreflight: true,
      }),
    ).toBe(transaction.id);
    expect(sendRawTransaction).toHaveBeenCalledExactlyOnceWith(
      expect.any(Uint8Array),
      {skipPreflight: true},
    );
    expect(signaturesOf(transaction)).toEqual([null]);
  });

  it('return their hex ID from a wallet that sends them', async () => {
    const {owner, payer, wallet} = await connectedWallet(SIGN_AND_SEND);
    const {connection, sendRawTransaction} = v2Connection();
    const fetch = vi.fn(async (_url: string, {body}: {body: string}) => {
      const [wire] = JSON.parse(body).params;
      const transaction = await TransactionV2.from(Buffer.from(wire, 'base64'));
      expect(await transaction.verifySignatures()).toBe(true);
      return Response.json({result: transaction.id});
    });
    vi.stubGlobal('fetch', fetch);
    const transaction = v2Transfer(payer);
    expect(await owner.sendTransaction(transaction, connection)).toBe(
      transaction.id,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sendRawTransaction).not.toHaveBeenCalled();

    const send = vi.spyOn(
      wallet.features['solana:signAndSendTransaction']!,
      'signAndSendTransaction',
    );
    // A wrong tail, and an ID without its padding.
    for (const length of [64, 32]) {
      send.mockResolvedValueOnce([{signature: new Uint8Array(length).fill(7)}]);
      await expect(
        owner.sendTransaction(transaction, connection),
      ).rejects.toMatchObject({
        message:
          'The wallet returned an invalid v2 transaction ID. It may already have submitted the transaction.',
        name: 'WalletSendTransactionError',
      });
    }
  });

  it.each(['Ed25519', 'ML-DSA-44'])(
    'keep the %s signature a co-signer applied before sending',
    async scheme => {
      const {owner, payer, wallet} = await connectedWallet();
      const cosigner =
        scheme === 'Ed25519'
          ? await Keypair.generate()
          : await MlDsa44Keypair.generate();
      const cosignerKey =
        'publicKey' in cosigner ? cosigner.publicKey : cosigner.signerAddress;
      const transaction = v2Transfer(payer, cosignerKey);
      await transaction.partialSign(cosigner);
      const {connection, sendRawTransaction} = v2Connection();
      expect(await owner.sendTransaction(transaction, connection)).toBe(
        transaction.id,
      );
      const sent = await TransactionV2.from(
        sendRawTransaction.mock.calls[0]![0],
      );
      const cosignature = signaturesOf(transaction)[1];
      expect(cosignature).not.toBeNull();
      expect(signaturesOf(sent)[1]).toEqual(cosignature);

      const feature = wallet.features['solana:signTransaction']!;
      const {signTransaction} = feature;
      const signInstead = vi.spyOn(feature, 'signTransaction');
      for (const [returned, message] of [
        [v2Transfer(payer), 'modified a transaction'],
        [v2Transfer(payer, cosignerKey), 'dropped the signature'],
      ] as const) {
        signInstead.mockImplementationOnce(({account}) =>
          signTransaction({
            account,
            transaction: returned.serialize({requireAllSignatures: false}),
          }),
        );
        await expect(
          owner.sendTransaction(transaction, connection),
        ).rejects.toThrow(message);
      }
      expect(sendRawTransaction).toHaveBeenCalledTimes(1);
    },
  );

  it('are checked against the co-signatures they had when the wallet was asked to sign', async () => {
    const {owner, payer, wallet} = await connectedWallet();
    const cosigner = await Keypair.generate();
    const transaction = v2Transfer(payer, cosigner.publicKey);
    await transaction.partialSign(cosigner);
    const feature = wallet.features['solana:signTransaction']!;
    const {signTransaction} = feature;
    vi.spyOn(feature, 'signTransaction').mockImplementationOnce(({account}) => {
      transaction.recentBlockhash =
        'SysvarC1ock11111111111111111111111111111111' as Blockhash;
      return signTransaction({
        account,
        transaction: v2Transfer(payer).serialize({
          requireAllSignatures: false,
        }),
      });
    });
    const {connection, sendRawTransaction} = v2Connection();
    await expect(
      owner.sendTransaction(transaction, connection),
    ).rejects.toThrow('modified a transaction');
    expect(signaturesOf(transaction)).toEqual([null, null]);
    expect(sendRawTransaction).not.toHaveBeenCalled();
  });

  it('refuse the signers option', async () => {
    const {owner, payer, wallet} = await connectedWallet();
    const sign = vi.spyOn(
      wallet.features['solana:signTransaction']!,
      'signTransaction',
    );
    const cosigner = await Keypair.generate();
    const {connection} = v2Connection();
    await expect(
      owner.sendTransaction(v2Transfer(payer, cosigner.publicKey), connection, {
        signers: [cosigner],
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('partialSign'),
      name: 'WalletSendTransactionError',
    });
    expect(sign).not.toHaveBeenCalled();
  });
});
