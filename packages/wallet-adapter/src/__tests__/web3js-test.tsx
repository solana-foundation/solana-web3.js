import {getBase58Decoder, getTransactionCodec} from '@solana/kit';
import type {Blockhash, Connection} from '@solana/web3.js';
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import {expect, it, vi} from 'vitest';

import {
  signingWallet,
  standardWallet,
  testController,
  SIGNATURE,
} from './helpers.js';

it('signs a legacy transaction and reports wallet rejection with its cause', async () => {
  const {owner, wallet, transaction, signTransaction, onError} =
    await signingWallet();
  transaction.lastValidBlockHeight = 42;
  const signed = await owner.getSnapshot().signTransaction!(transaction);
  expect(signed).toBeInstanceOf(Transaction);
  expect(signed.signature).toEqual(SIGNATURE);
  expect(signed.lastValidBlockHeight).toBe(42);
  expect(signTransaction).toHaveBeenCalledTimes(1);
  const rejection = new Error('Wallet rejected signing');
  // The failure is attributed to the wallet that was signing, even if the connection changed meanwhile.
  signTransaction.mockImplementationOnce(async () => {
    await owner.disconnect();
    throw rejection;
  });
  await expect(
    owner.getSnapshot().signTransaction!(transaction),
  ).rejects.toMatchObject({
    cause: rejection,
  });
  expect(onError).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({cause: rejection}),
    expect.objectContaining({name: wallet.name}),
  );
});

it('signs a mixed legacy and versioned batch, keeping order and class', async () => {
  const {owner, wallet, transaction, signTransaction} = await signingWallet();
  const versioned = new VersionedTransaction(
    new TransactionMessage({
      instructions: transaction.instructions,
      payerKey: transaction.feePayer!,
      recentBlockhash: transaction.recentBlockhash as Blockhash,
    }).compileToV0Message(),
  );
  wallet.features['solana:signTransaction'].supportedTransactionVersions = [
    'legacy',
  ];
  await expect(
    owner.getSnapshot().signAllTransactions!([transaction, versioned]),
  ).rejects.toMatchObject({
    name: 'WalletSignTransactionError',
  });
  expect(signTransaction).not.toHaveBeenCalled();
  wallet.features['solana:signTransaction'].supportedTransactionVersions = [
    'legacy',
    0,
  ];
  const [legacy, signed] = await owner.getSnapshot().signAllTransactions!([
    transaction,
    versioned,
  ]);
  expect(legacy).toBeInstanceOf(Transaction);
  expect(legacy).toMatchObject({signature: SIGNATURE});
  expect(signed).toBeInstanceOf(VersionedTransaction);
  expect(signed!.signatures[0]).toEqual(SIGNATURE);
  const sign = signTransaction.getMockImplementation()!;
  signTransaction.mockImplementationOnce(async (...inputs) =>
    (await sign(...inputs)).reverse(),
  );
  await expect(
    owner.getSnapshot().signAllTransactions!([transaction, versioned]),
  ).rejects.toMatchObject({
    name: 'WalletSignTransactionError',
  });
});

it('prefers wallet submission over signing even when the wallet can do both', async () => {
  const base = standardWallet();
  const signAndSendTransaction = vi.fn(
    async (_input: {account: unknown}): Promise<{signature: Uint8Array}[]> => [
      {signature: SIGNATURE},
    ],
  );
  const wallet = {
    ...base.wallet,
    accounts: base.wallet.accounts.map(account => ({
      ...account,
      features: [
        'solana:signAndSendTransaction',
        'solana:signTransaction',
      ] as const,
    })),
    features: {
      ...base.wallet.features,
      'solana:signAndSendTransaction': {
        signAndSendTransaction,
        supportedTransactionVersions: ['legacy'],
        version: '1.0.0',
      },
      'solana:signTransaction': {
        signTransaction: vi.fn(async () => {
          throw new Error('Wallet broadcast should take precedence');
        }),
        supportedTransactionVersions: ['legacy'],
        version: '1.0.0',
      },
    },
  };
  const onError = vi.fn();
  const owner = testController(wallet, {onError});
  owner.select(wallet.name);
  await owner.connect();
  expect(owner.getSnapshot().signTransaction).toBeTypeOf('function');
  const transaction = new Transaction({
    feePayer: owner.getSnapshot().publicKey!,
    recentBlockhash: getBase58Decoder().decode(
      new Uint8Array(32).fill(1),
    ) as Blockhash,
  });
  const sendRawTransaction = vi.fn();
  expect(
    await owner.sendTransaction(
      transaction,
      {sendRawTransaction} as unknown as Connection,
      {
        maxRetries: 2n,
        minContextSlot: 123n,
        preflightCommitment: 'confirmed',
        skipPreflight: false,
      },
    ),
  ).toBe(getBase58Decoder().decode(SIGNATURE));
  expect(signAndSendTransaction).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      chain: 'solana:devnet',
      options: {
        maxRetries: 2,
        minContextSlot: 123,
        preflightCommitment: 'confirmed',
        skipPreflight: false,
      },
    }),
  );
  // Wallets compare the account by identity; the Kit UI handle is not the wallet's account object.
  expect(signAndSendTransaction.mock.calls[0]![0]!.account).toBe(
    wallet.accounts[0],
  );
  expect(sendRawTransaction).not.toHaveBeenCalled();
  // Wallet Standard options are numbers; values that would round are refused, not sent.
  await expect(
    owner.sendTransaction(
      transaction,
      {sendRawTransaction} as unknown as Connection,
      {maxRetries: 2n ** 60n},
    ),
  ).rejects.toMatchObject({
    cause: {name: 'RangeError'},
    name: 'WalletSendTransactionError',
  });
  signAndSendTransaction.mockResolvedValueOnce([]);
  await expect(
    owner.sendTransaction(transaction, {
      sendRawTransaction,
    } as unknown as Connection),
  ).rejects.toMatchObject({name: 'WalletSendTransactionError'});
  const rejection = new Error('Wallet declined submission');
  onError.mockClear();
  signAndSendTransaction.mockImplementationOnce(async () => {
    await owner.disconnect();
    throw rejection;
  });
  await expect(
    owner.sendTransaction(transaction, {
      sendRawTransaction,
    } as unknown as Connection),
  ).rejects.toMatchObject({
    cause: rejection,
    name: 'WalletSendTransactionError',
  });
  expect(owner.getSnapshot().wallet).toBeNull();
  expect(onError).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({cause: rejection}),
    expect.objectContaining({
      name: wallet.name,
    }),
  );
  expect(
    wallet.features['solana:signTransaction'].signTransaction,
  ).not.toHaveBeenCalled();
  expect(sendRawTransaction).not.toHaveBeenCalled();
});

it('co-signs a versioned transaction with extra transaction signers', async () => {
  const {owner, transaction} = await signingWallet();
  const keypair = await Keypair.generate();
  const versioned = new VersionedTransaction(
    new TransactionMessage({
      instructions: [
        ...transaction.instructions,
        SystemProgram.transfer({
          fromPubkey: keypair.publicKey,
          lamports: 1n,
          toPubkey: transaction.feePayer!,
        }),
      ],
      payerKey: transaction.feePayer!,
      recentBlockhash: transaction.recentBlockhash as Blockhash,
    }).compileToV0Message(),
  );
  const extra = {
    address: keypair.address,
    signTransactions: keypair.signTransactions,
  };
  const sign = vi.spyOn(VersionedTransaction.prototype, 'sign');
  const sendRawTransaction = vi.fn(
    async () => getBase58Decoder().decode(SIGNATURE) as string,
  );
  try {
    await owner.sendTransaction(
      versioned,
      {sendRawTransaction} as unknown as Connection,
      {signers: [extra as never]},
    );
    expect(sign).toHaveBeenCalledExactlyOnceWith([extra]);
  } finally {
    sign.mockRestore();
  }
});

it('submits wallet-signed bytes through the supplied connection otherwise', async () => {
  const {owner, transaction, signTransaction, onError} = await signingWallet();
  transaction.addSignature(transaction.feePayer!, SIGNATURE);
  const originalMessage = transaction.serializeMessage();
  transaction.feePayer = undefined;
  const expectedSignature = getBase58Decoder().decode(SIGNATURE);
  const sendRawTransaction = vi.fn(
    async (_bytes: Uint8Array, _options: unknown) => expectedSignature,
  );
  expect(
    await owner.sendTransaction(
      transaction,
      {sendRawTransaction} as unknown as Connection,
      {
        skipPreflight: true,
      },
    ),
  ).toBe(expectedSignature);
  expect(sendRawTransaction).toHaveBeenCalledTimes(1);
  const [bytes, options] = sendRawTransaction.mock.calls[0]!;
  expect(Transaction.from(bytes).signature).toEqual(SIGNATURE);
  expect(Transaction.from(bytes).serializeMessage()).toEqual(originalMessage);
  expect(options).toEqual({skipPreflight: true});
  const declined = new Error('Wallet declined signing');
  signTransaction.mockRejectedValueOnce(declined);
  onError.mockClear();
  await expect(
    owner.sendTransaction(transaction, {
      sendRawTransaction,
    } as unknown as Connection),
  ).rejects.toMatchObject({
    cause: declined,
    name: 'WalletSendTransactionError',
  });
  expect(onError).toHaveBeenCalledTimes(1);
});

it('rejects two outputs for one signing request', async () => {
  const count = 2;
  const {owner, transaction, signTransaction} = await signingWallet();
  const sign = signTransaction.getMockImplementation()!;
  signTransaction.mockImplementationOnce(async input => {
    const [output] = await sign(input);
    return Array.from({length: count}, () => output!);
  });
  await expect(
    owner.getSnapshot().signTransaction!(transaction),
  ).rejects.toMatchObject({
    name: 'WalletSignTransactionError',
  });
});

it.each([
  ['blockheight', 'instructions'],
  ['blockheight', 'blockhash'],
  ['nonce', 'instructions'],
  ['nonce', 'blockhash'],
  ['nonce', 'prepended instruction'],
  ['blockheight', 'nonce switch'],
])(
  'keeps %s metadata only while the wallet leaves the lifetime token unchanged (%s changed)',
  async (lifetime, change) => {
    const {owner, transaction, signTransaction} = await signingWallet();
    if (lifetime === 'blockheight') transaction.lastValidBlockHeight = 42;
    else {
      transaction.nonceInfo = {
        nonce: transaction.recentBlockhash!,
        nonceInstruction: SystemProgram.nonceAdvance({
          authorizedPubkey: transaction.feePayer!,
          noncePubkey: new PublicKey(new Uint8Array(32).fill(2)),
        }),
      };
      transaction.minNonceContextSlot = 17n;
    }
    signTransaction.mockImplementationOnce(async input => {
      const modified = Transaction.from(input.transaction);
      if (change === 'blockhash')
        modified.recentBlockhash = getBase58Decoder().decode(
          new Uint8Array(32).fill(2),
        ) as Blockhash;
      else if (change === 'nonce switch') {
        modified.instructions.unshift(
          SystemProgram.nonceAdvance({
            authorizedPubkey: modified.feePayer!,
            noncePubkey: new PublicKey(new Uint8Array(32).fill(4)),
          }),
        );
      } else if (change === 'prepended instruction') {
        modified.nonceInfo = undefined;
        modified.instructions.unshift(
          SystemProgram.transfer({
            fromPubkey: modified.feePayer!,
            lamports: 3n,
            toPubkey: modified.feePayer!,
          }),
        );
      } else
        modified.add(
          SystemProgram.transfer({
            fromPubkey: modified.feePayer!,
            lamports: 2n,
            toPubkey: modified.feePayer!,
          }),
        );
      modified.addSignature(modified.feePayer!, SIGNATURE);
      const bytes = await modified.serialize({
        requireAllSignatures: false,
        verifySignatures: false,
      });
      return [{signedTransaction: new Uint8Array(bytes)}];
    });
    const signed = await owner.getSnapshot().signTransaction!(transaction);
    expect(signed.serializeMessage()).not.toEqual(
      transaction.serializeMessage(),
    );
    expect(signed.signature).toEqual(SIGNATURE);
    if (
      change === 'blockhash' ||
      change === 'prepended instruction' ||
      change === 'nonce switch'
    ) {
      expect(signed.lastValidBlockHeight).toBeUndefined();
      expect(signed.nonceInfo).toBeUndefined();
      expect(signed.minNonceContextSlot).toBeUndefined();
    } else if (lifetime === 'blockheight')
      expect(signed.lastValidBlockHeight).toBe(42);
    else {
      expect(signed.nonceInfo?.nonce).toBe(transaction.nonceInfo!.nonce);
      expect(signed.nonceInfo?.nonceInstruction).toBe(signed.instructions[0]);
      expect(signed.minNonceContextSlot).toBe(17n);
      expect(signed.compileMessage().instructions).toHaveLength(3);
    }
  },
);

it.each(['draft', 'nonce'] as const)(
  'prepares an unsigned legacy %s without replacing supplied lifetimes',
  async lifetime => {
    const {owner, transaction, signTransaction} = await signingWallet();
    const blockhash = transaction.recentBlockhash!;
    const payer = transaction.feePayer!;
    if (lifetime === 'nonce')
      transaction.nonceInfo = {
        nonce: blockhash,
        nonceInstruction: SystemProgram.nonceAdvance({
          authorizedPubkey: payer,
          noncePubkey: payer,
        }),
      };
    transaction.feePayer = undefined;
    transaction.recentBlockhash = undefined;
    const getLatestBlockhash = vi.fn(async () => ({
      blockhash,
      lastValidBlockHeight: 42n,
    }));
    const sendRawTransaction = vi.fn(async () =>
      getBase58Decoder().decode(SIGNATURE),
    );
    await owner.sendTransaction(
      transaction,
      {getLatestBlockhash, sendRawTransaction} as unknown as Connection,
      {
        minContextSlot: 123n,
        preflightCommitment: 'confirmed',
      },
    );
    if (lifetime === 'draft') {
      expect(getLatestBlockhash).toHaveBeenCalledExactlyOnceWith({
        commitment: 'confirmed',
        minContextSlot: 123n,
      });
      expect(transaction.lastValidBlockHeight).toBe(42n);
    } else expect(getLatestBlockhash).not.toHaveBeenCalled();
    const sent = Transaction.from(
      signTransaction.mock.calls[0]![0]!.transaction,
    );
    expect(sent.feePayer).toEqual(payer);
    expect(sent.recentBlockhash).toBe(blockhash);
    expect(sent.instructions).toHaveLength(lifetime === 'nonce' ? 2 : 1);
  },
);

it('does not overwrite a lifetime completed while fetching a blockhash', async () => {
  const {owner, transaction, signTransaction} = await signingWallet();
  const callerBlockhash = getBase58Decoder().decode(
    new Uint8Array(32).fill(2),
  ) as Blockhash;
  const fetchedBlockhash = getBase58Decoder().decode(
    new Uint8Array(32).fill(3),
  ) as Blockhash;
  transaction.recentBlockhash = undefined;
  let resolveLookup!: (value: {
    blockhash: Blockhash;
    lastValidBlockHeight: bigint;
  }) => void;
  const getLatestBlockhash = vi.fn(
    () =>
      new Promise<{
        blockhash: Blockhash;
        lastValidBlockHeight: bigint;
      }>(resolve => {
        resolveLookup = resolve;
      }),
  );
  const send = owner.sendTransaction(transaction, {
    getLatestBlockhash,
    sendRawTransaction: vi.fn(),
  } as unknown as Connection);
  transaction.recentBlockhash = callerBlockhash;
  transaction.lastValidBlockHeight = 42n;
  resolveLookup({blockhash: fetchedBlockhash, lastValidBlockHeight: 99n});
  await send;
  expect(transaction.recentBlockhash).toBe(callerBlockhash);
  expect(transaction.lastValidBlockHeight).toBe(42n);
  expect(
    Transaction.from(signTransaction.mock.calls[0]![0]!.transaction)
      .recentBlockhash,
  ).toBe(callerBlockhash);
});

it.each([
  ['disconnected', 'WalletNotConnectedError'],
  ['read-only', 'WalletNotReadyError'],
] as const)(
  'rejects submission with a %s wallet using the v1 error class',
  async (state, causeName) => {
    const {wallet} = standardWallet();
    const owner = testController(wallet);
    if (state === 'read-only') {
      owner.select(wallet.name);
      await owner.connect();
    }
    await expect(
      owner.sendTransaction(new Transaction(), {} as Connection),
    ).rejects.toMatchObject({name: causeName});
  },
);

it.each([
  ['https://api.mainnet-beta.solana.com', 'solana:devnet', true],
  ['https://api.mainnet.solana.com', 'solana:devnet', true],
  ['https://api.testnet.solana.com', 'solana:devnet', true],
  ['https://api.devnet.solana.com', 'solana:mainnet', true],
  ['https://api.devnet.solana.com', 'solana:devnet', false],
  // Hosts Solana does not operate can serve any cluster, whatever their name suggests.
  ['https://mainnet.helius-rpc.com/?api-key=x', 'solana:devnet', false],
  ['https://rpc.my-devnet-proxy.example', 'solana:mainnet', false],
  ['http://127.0.0.1:8899', 'solana:mainnet', false],
  ['https://rpc.example.com', 'solana:devnet', false],
] as const)(
  'submitting through %s while configured for %s refuses the transaction (%s)',
  async (rpcEndpoint, chain, rejects) => {
    const {owner, transaction} = await signingWallet({chain});
    const sendRawTransaction = vi.fn(async () => 'sig');
    const connection = {
      rpcEndpoint,
      sendRawTransaction,
    } as unknown as Connection;
    const promise = owner.sendTransaction(transaction, connection);
    if (rejects) {
      await expect(promise).rejects.toMatchObject({name: 'WalletConfigError'});
      expect(sendRawTransaction).not.toHaveBeenCalled();
    } else {
      await promise;
      expect(sendRawTransaction).toHaveBeenCalledOnce();
    }
  },
);

it('leaves the transaction untouched when a send option is refused', async () => {
  const base = standardWallet();
  const wallet = {
    ...base.wallet,
    accounts: base.wallet.accounts.map(account => ({
      ...account,
      features: ['solana:signAndSendTransaction'] as const,
    })),
    features: {
      ...base.wallet.features,
      'solana:signAndSendTransaction': {
        signAndSendTransaction: vi.fn(async () => [{signature: SIGNATURE}]),
        supportedTransactionVersions: ['legacy'],
        version: '1.0.0',
      },
    },
  };
  const owner = testController(wallet);
  owner.select(wallet.name);
  await owner.connect();
  const getLatestBlockhash = vi.fn();
  const transaction = new Transaction();

  await expect(
    owner.sendTransaction(
      transaction,
      {getLatestBlockhash} as unknown as Connection,
      {maxRetries: 2n ** 60n},
    ),
  ).rejects.toMatchObject({
    cause: {name: 'RangeError'},
    name: 'WalletSendTransactionError',
  });

  expect(transaction.feePayer).toBeUndefined();
  expect(transaction.recentBlockhash).toBeUndefined();
  expect(getLatestBlockhash).not.toHaveBeenCalled();
});

it('refuses wallet output that drops a caller-supplied signature', async () => {
  const {owner, transaction, signTransaction} = await signingWallet();
  const extra = await Keypair.generate();
  transaction.add(
    SystemProgram.transfer({
      fromPubkey: extra.publicKey,
      lamports: 1n,
      toPubkey: transaction.feePayer!,
    }),
  );
  const expectedSignature = getBase58Decoder().decode(SIGNATURE);
  const sendRawTransaction = vi.fn(async () => expectedSignature);
  const connection = {sendRawTransaction} as unknown as Connection;
  const codec = getTransactionCodec();

  expect(
    await owner.sendTransaction(transaction, connection, {signers: [extra]}),
  ).toBe(expectedSignature);
  const sign = signTransaction.getMockImplementation()!;
  signTransaction.mockImplementationOnce(async input => {
    const [output] = await sign(input);
    const decoded = codec.decode(output!.signedTransaction);
    return [
      {
        signedTransaction: codec.encode({
          ...decoded,
          signatures: {
            ...decoded.signatures,
            [extra.address]: null,
          },
        }),
      },
    ];
  });
  const promise = owner.sendTransaction(transaction, connection, {
    signers: [extra],
  });

  await expect(promise).rejects.toMatchObject({
    name: 'WalletSendTransactionError',
  });
  expect(sendRawTransaction).toHaveBeenCalledTimes(1);
});
it('refuses wallet output that drops a signature the caller applied before sending', async () => {
  const {owner, transaction, signTransaction} = await signingWallet();
  const extra = await Keypair.generate();
  transaction.add(
    SystemProgram.transfer({
      fromPubkey: extra.publicKey,
      lamports: 1n,
      toPubkey: transaction.feePayer!,
    }),
  );
  await transaction.partialSign(extra);
  const expectedSignature = getBase58Decoder().decode(SIGNATURE);
  const sendRawTransaction = vi.fn(async () => expectedSignature);
  const connection = {sendRawTransaction} as unknown as Connection;
  const codec = getTransactionCodec();

  expect(await owner.sendTransaction(transaction, connection)).toBe(
    expectedSignature,
  );
  const sign = signTransaction.getMockImplementation()!;
  signTransaction.mockImplementationOnce(async input => {
    const [output] = await sign(input);
    const decoded = codec.decode(output!.signedTransaction);
    return [
      {
        signedTransaction: codec.encode({
          ...decoded,
          signatures: {...decoded.signatures, [extra.address]: null},
        }),
      },
    ];
  });

  await expect(
    owner.sendTransaction(transaction, connection),
  ).rejects.toMatchObject({name: 'WalletSendTransactionError'});
  expect(sendRawTransaction).toHaveBeenCalledTimes(1);
});

it('submits what the caller authorized when the transaction changes while the wallet is asked', async () => {
  const {owner, transaction, signTransaction} = await signingWallet();
  const extra = await Keypair.generate();
  transaction.add(
    SystemProgram.transfer({
      fromPubkey: extra.publicKey,
      lamports: 1n,
      toPubkey: transaction.feePayer!,
    }),
  );
  await transaction.partialSign(extra);
  const message = transaction.serializeMessage();
  const cosignature = transaction.signatures[1]!.signature;
  const expectedSignature = getBase58Decoder().decode(SIGNATURE);
  const sendRawTransaction = vi.fn(
    async (_bytes: Uint8Array) => expectedSignature,
  );
  const sign = signTransaction.getMockImplementation()!;
  signTransaction.mockImplementationOnce(async input => {
    transaction.recentBlockhash =
      'SysvarC1ock11111111111111111111111111111111' as Blockhash;
    return await sign(input);
  });

  expect(
    await owner.sendTransaction(transaction, {
      sendRawTransaction,
    } as unknown as Connection),
  ).toBe(expectedSignature);
  const sent = Transaction.from(sendRawTransaction.mock.calls[0]![0]);
  expect(sent.serializeMessage()).toEqual(message);
  expect(sent.signatures[1]!.signature).toEqual(cosignature);
});

it('refuses wallet output whose message no longer requires a caller-supplied signer', async () => {
  const {owner, transaction, signTransaction} = await signingWallet();
  const extra = await Keypair.generate();
  transaction.add(
    SystemProgram.transfer({
      fromPubkey: extra.publicKey,
      lamports: 1n,
      toPubkey: transaction.feePayer!,
    }),
  );
  const sendRawTransaction = vi.fn(async () =>
    getBase58Decoder().decode(SIGNATURE),
  );
  const connection = {sendRawTransaction} as unknown as Connection;
  const stripped = new Transaction({
    blockhash: transaction.recentBlockhash!,
    feePayer: transaction.feePayer!,
    lastValidBlockHeight: 0,
  }).add(transaction.instructions[0]!);
  const sign = signTransaction.getMockImplementation()!;
  signTransaction.mockImplementationOnce(
    async input =>
      await sign({
        ...input,
        transaction: await stripped.serialize({
          requireAllSignatures: false,
          verifySignatures: false,
        }),
      }),
  );

  await expect(
    owner.sendTransaction(transaction, connection, {signers: [extra]}),
  ).rejects.toMatchObject({name: 'WalletSendTransactionError'});
  expect(sendRawTransaction).not.toHaveBeenCalled();
});

it('refuses versioned wallet output that drops a caller-supplied signature', async () => {
  const {owner, transaction, signTransaction} = await signingWallet();
  const extra = await Keypair.generate();
  const versioned = new VersionedTransaction(
    new TransactionMessage({
      instructions: [
        ...transaction.instructions,
        SystemProgram.transfer({
          fromPubkey: extra.publicKey,
          lamports: 1n,
          toPubkey: transaction.feePayer!,
        }),
      ],
      payerKey: transaction.feePayer!,
      recentBlockhash: transaction.recentBlockhash as Blockhash,
    }).compileToV0Message(),
  );
  const expectedSignature = getBase58Decoder().decode(SIGNATURE);
  const sendRawTransaction = vi.fn(async () => expectedSignature);
  const connection = {sendRawTransaction} as unknown as Connection;
  const codec = getTransactionCodec();

  expect(
    await owner.sendTransaction(versioned, connection, {signers: [extra]}),
  ).toBe(expectedSignature);
  const sign = signTransaction.getMockImplementation()!;
  signTransaction.mockImplementationOnce(async input => {
    const [output] = await sign(input);
    const decoded = codec.decode(output!.signedTransaction);
    return [
      {
        signedTransaction: codec.encode({
          ...decoded,
          signatures: {...decoded.signatures, [extra.address]: null},
        }),
      },
    ];
  });

  await expect(
    owner.sendTransaction(versioned, connection, {signers: [extra]}),
  ).rejects.toMatchObject({name: 'WalletSendTransactionError'});
  expect(sendRawTransaction).toHaveBeenCalledTimes(1);
});
