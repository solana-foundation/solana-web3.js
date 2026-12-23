import {
  ML_DSA_44_SIGNATURE_SCHEME,
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createKeyPairSignerFromPrivateKeyBytes,
  createTransactionMessage,
  createTypedSigner,
  generateKeyPairSigner,
  getAddressEncoder,
  getOffchainMessageV1Decoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signatureBytes,
  verifySignature,
  type Address,
  type Blockhash,
} from '@solana/kit';
import {ML_DSA_44} from '@solana/web3.js-signature-schemes';
import {isWalletStandardError} from '@wallet-standard/errors';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {createMlDsa44Signer} from '../ml-dsa-44-signer.js';
import {TEST_WALLET_FEATURES, createTestWallet} from '../wallet.js';

const MEMO_PROGRAM = address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const LOOKUP_TABLE = address('AddressLookupTab1e1111111111111111111111111');
const LOOKED_UP_ACCOUNT = address(
  'SysvarC1ock11111111111111111111111111111111',
);

function memoTransactionMessage(
  feePayer: Address,
  accounts: {address: Address; role: AccountRole}[] = [],
) {
  return pipe(
    createTransactionMessage({version: 0}),
    message => setTransactionMessageFeePayer(feePayer, message),
    message =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: '11111111111111111111111111111111' as Blockhash,
          lastValidBlockHeight: 0n,
        },
        message,
      ),
    message =>
      appendTransactionMessageInstruction(
        {accounts, data: new Uint8Array([1]), programAddress: MEMO_PROGRAM},
        message,
      ),
  );
}

/** An unsigned v2 wire transaction that `feePayer` pays for and `cosigners` sign. */
function v2Transaction(feePayer: Address, ...cosigners: Address[]) {
  const message = pipe(
    createTransactionMessage({version: 2}),
    message => setTransactionMessageFeePayer(feePayer, message),
    message =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: '11111111111111111111111111111111' as Blockhash,
          lastValidBlockHeight: 0n,
        },
        message,
      ),
    message =>
      appendTransactionMessageInstruction(
        {
          accounts: cosigners.map(cosigner => ({
            address: cosigner,
            role: AccountRole.READONLY_SIGNER,
          })),
          data: new Uint8Array([1]),
          programAddress: MEMO_PROGRAM,
        },
        message,
      ),
  );
  const transaction = compileTransaction(message);
  return {
    messageBytes: new Uint8Array(transaction.messageBytes),
    wire: new Uint8Array(getTransactionEncoder().encode(transaction)),
  };
}

const SEED = Uint8Array.from({length: 32}, (_, index) => index);

/** A connected wallet with every feature, an ML-DSA-44 account and an Ed25519 account. */
async function mixedWallet() {
  const mlDsaSigner = await createMlDsa44Signer(SEED);
  const ed25519Signer = await generateKeyPairSigner();
  const {wallet} = await createTestWallet({
    features: TEST_WALLET_FEATURES,
    rpcUrl: 'http://rpc.test',
    signers: [mlDsaSigner, ed25519Signer],
    supportedTransactionVersions: ['legacy', 0, 1, 2],
  });
  await wallet.features['standard:connect']!.connect();
  return {ed25519Signer, mlDsaSigner, wallet};
}

function addressBytes(value: Address) {
  return new Uint8Array(getAddressEncoder().encode(value));
}

async function manualWallet() {
  return await createTestWallet({
    features: [
      'standard:connect',
      'solana:signMessage',
      'solana:signTransaction',
    ],
    mode: 'manual',
  });
}

describe('createTestWallet', () => {
  it('holds a non-silent connect for approval', async () => {
    const {approvals, wallet} = await manualWallet();
    const connect = wallet.features['standard:connect']!.connect();
    expect(approvals.pending()).toEqual([
      {id: 1, inputs: [], method: 'standard:connect'},
    ]);
    expect(wallet.accounts).toEqual([]);
    approvals.approve(1);
    await connect;
    expect(wallet.accounts).toHaveLength(1);
  });

  it('returns no accounts from a silent connect before approval', async () => {
    const {approvals, wallet} = await manualWallet();
    const {accounts} = await wallet.features['standard:connect']!.connect({
      silent: true,
    });
    expect(accounts).toEqual([]);
    expect(approvals.pending()).toEqual([]);
    expect(wallet.accounts).toEqual([]);
  });

  it('connects silently without asking in auto mode', async () => {
    const {approvals, wallet} = await createTestWallet({
      features: ['standard:connect'],
      mode: 'auto',
    });
    const {accounts} = await wallet.features['standard:connect']!.connect({
      silent: true,
    });
    expect(accounts).toHaveLength(1);
    expect(approvals.pending()).toEqual([]);
    expect(wallet.accounts).toHaveLength(1);
  });

  it('summarizes a message and rejects it as the user', async () => {
    const {approvals, signers, wallet} = await manualWallet();
    const signing = wallet.features['solana:signMessage']!.signMessage({
      account: {address: signers[0]!.address},
      message: new TextEncoder().encode('gm'),
    });
    expect(approvals.pending()[0]!.inputs).toEqual([
      {account: signers[0]!.address, message: 'gm'},
    ]);
    approvals.reject(1);
    expect(
      isWalletStandardError(await signing.catch((error: unknown) => error)),
    ).toBe(true);
  });

  it('signs the message bytes that were approved', async () => {
    const {approvals, signers, wallet} = await manualWallet();
    const message = new TextEncoder().encode('gm');
    const signing = wallet.features['solana:signMessage']!.signMessage({
      account: {address: signers[0]!.address},
      message,
    });
    message.set(new TextEncoder().encode('no'));
    approvals.approve(1);
    const [output] = await signing;
    expect(new TextDecoder().decode(output!.signedMessage)).toBe('gm');
  });

  it('signs the offchain message and signers that were approved', async () => {
    const {approvals, signers, wallet} = await createTestWallet({
      features: ['standard:connect', 'solana:signOffchainMessage'],
      mode: 'manual',
    });
    const signer = signers[0]!.address;
    const requiredSigner = new Uint8Array(getAddressEncoder().encode(signer));
    const signing = wallet.features[
      'solana:signOffchainMessage'
    ]!.signOffchainMessage({
      account: {address: signer},
      message: 'gm',
      requiredSigners: [requiredSigner],
    });
    expect(approvals.pending()[0]!.inputs).toEqual([
      {account: signer, message: 'gm'},
    ]);
    requiredSigner.fill(0);
    approvals.approve(1);
    const [output] = await signing;
    expect(
      getOffchainMessageV1Decoder().decode(output!.signedOffchainMessage),
    ).toMatchObject({
      content: 'gm',
      requiredSignatories: [{address: signer}],
      version: 1,
    });
  });

  it('summarizes a transaction', async () => {
    const {approvals, signers, wallet} = await manualWallet();
    const feePayer = signers[0]!.address;
    const transaction = getTransactionEncoder().encode(
      compileTransaction(memoTransactionMessage(feePayer)),
    );
    const signing = wallet.features['solana:signTransaction']!.signTransaction({
      account: {address: feePayer},
      transaction: new Uint8Array(transaction),
    });
    expect(approvals.pending()[0]!.inputs).toEqual([
      {
        account: feePayer,
        feePayer,
        instructions: 1,
        programs: [MEMO_PROGRAM],
        version: 0,
      },
    ]);
    approvals.approve(1);
    const [output] = await signing;
    expect(output!.signedTransaction).toHaveLength(transaction.length);
  });

  it('summarizes a transaction that loads accounts from a lookup table', async () => {
    const {approvals, signers, wallet} = await manualWallet();
    const feePayer = signers[0]!.address;
    const message = compressTransactionMessageUsingAddressLookupTables(
      memoTransactionMessage(feePayer, [
        {address: LOOKED_UP_ACCOUNT, role: AccountRole.READONLY},
      ]),
      {[LOOKUP_TABLE]: [LOOKED_UP_ACCOUNT]},
    );
    const transaction = getTransactionEncoder().encode(
      compileTransaction(message),
    );
    void wallet.features['solana:signTransaction']!.signTransaction({
      account: {address: feePayer},
      transaction: new Uint8Array(transaction),
    });
    expect(approvals.pending()[0]!.inputs).toEqual([
      {
        account: feePayer,
        feePayer,
        instructions: 1,
        programs: [MEMO_PROGRAM],
        version: 0,
      },
    ]);
  });
});

describe('createMlDsa44Signer', () => {
  it('derives the SIMD-0759 address of a seed', async () => {
    const signer = await createMlDsa44Signer(SEED);
    expect(signer.address).toBe('ANs5WiVVQwFjf89gEkMyDbSHCfKm2UznpRjMCkhfaRGz');
    expect(signer.bump).toBe(253);
    expect(signer.publicKey).toHaveLength(1312);
  });

  it('rejects a seed that is not 32 bytes', async () => {
    await expect(createMlDsa44Signer(new Uint8Array(64))).rejects.toThrow(
      'must be 32 bytes',
    );
  });
});

describe('createTestWallet with an ML-DSA-44 signer', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('requires the typed signer feature', async () => {
    await expect(
      createTestWallet({signers: [await createMlDsa44Signer(SEED)]}),
    ).rejects.toThrow('solana:typedSigner');
  });

  it('requires transaction version 2', async () => {
    await expect(
      createTestWallet({
        features: ['solana:signTransaction', 'solana:typedSigner'],
        signers: [await createMlDsa44Signer(SEED)],
      }),
    ).rejects.toThrow('supportedTransactionVersions');
  });

  it.each(['solana:signIn', 'solana:signOffchainMessage'] as const)(
    'requires a signer that signs bytes for %s',
    async feature => {
      const {publicKey} = await createMlDsa44Signer(SEED);
      const signer = await createTypedSigner({
        publicKey,
        scheme: ML_DSA_44_SIGNATURE_SCHEME,
        sign: () => new Uint8Array(2420),
      });
      await expect(
        createTestWallet({
          features: [feature, 'solana:typedSigner'],
          signers: [signer],
          supportedTransactionVersions: [2],
        }),
      ).rejects.toThrow('createMlDsa44Signer');
    },
  );

  it('lists the features that each account supports', async () => {
    const {ed25519Signer, mlDsaSigner, wallet} = await mixedWallet();
    expect(wallet.accounts).toMatchObject([
      {
        address: mlDsaSigner.address,
        features: [
          'solana:signTransaction',
          'solana:signAndSendTransaction',
          'solana:signIn',
          'solana:signOffchainMessage',
          'solana:typedSigner',
        ],
        publicKey: mlDsaSigner.publicKey,
      },
      {
        address: ed25519Signer.address,
        features: TEST_WALLET_FEATURES.filter(feature =>
          feature.startsWith('solana:'),
        ),
        publicKey: new Uint8Array(
          getAddressEncoder().encode(ed25519Signer.address),
        ),
      },
    ]);
  });

  it('describes its connected accounts as typed signers', async () => {
    const {ed25519Signer, mlDsaSigner, wallet} = await mixedWallet();
    const {getTypedSigner, supportedSignatureSchemes} =
      wallet.features['solana:typedSigner']!;
    const [mlDsaAccount, ed25519Account] = wallet.accounts;
    expect(supportedSignatureSchemes).toEqual(['ml-dsa-44', 'ed25519']);
    expect(getTypedSigner(mlDsaSigner.address)).toEqual({
      address: mlDsaSigner.address,
      bump: 253,
      publicKey: mlDsaAccount!.publicKey,
      signatureScheme: 'ml-dsa-44',
    });
    expect(getTypedSigner(ed25519Signer.address)).toEqual({
      address: ed25519Signer.address,
      publicKey: ed25519Account!.publicKey,
      signatureScheme: 'ed25519',
    });
    expect(getTypedSigner(MEMO_PROGRAM)).toBeUndefined();
    await wallet.features['standard:disconnect']!.disconnect();
    expect(getTypedSigner(mlDsaSigner.address)).toBeUndefined();
  });

  it('describes no typed signer before a connection is approved', async () => {
    const signer = await createMlDsa44Signer(SEED);
    const {approvals, wallet} = await createTestWallet({
      features: ['standard:connect', 'solana:typedSigner'],
      mode: 'manual',
      signers: [signer],
      supportedTransactionVersions: [2],
    });
    const {getTypedSigner} = wallet.features['solana:typedSigner']!;
    const connect = wallet.features['standard:connect']!.connect();
    expect(getTypedSigner(signer.address)).toBeUndefined();
    approvals.approve(1);
    await connect;
    expect(getTypedSigner(signer.address)).toBeDefined();
  });

  it('signs its own slot of a v2 transaction', async () => {
    const {ed25519Signer, mlDsaSigner, wallet} = await mixedWallet();
    const {signTransaction} = wallet.features['solana:signTransaction']!;
    const {messageBytes, wire} = v2Transaction(
      mlDsaSigner.address,
      ed25519Signer.address,
    );
    const unsignedSlot = new Uint8Array(65);

    const [byMlDsa] = await signTransaction({
      account: {address: mlDsaSigner.address},
      transaction: wire,
    });
    const signed = byMlDsa!.signedTransaction;
    const typedSignature = signed.slice(messageBytes.length, -65);
    expect(signed.slice(0, messageBytes.length)).toEqual(messageBytes);
    expect(typedSignature).toHaveLength(3734);
    expect(typedSignature.slice(0, 2)).toEqual(
      Uint8Array.of(1, mlDsaSigner.bump),
    );
    expect(typedSignature.slice(2, 1314)).toEqual(mlDsaSigner.publicKey);
    expect(
      await ML_DSA_44.verify(
        typedSignature.slice(1314),
        messageBytes,
        typedSignature.slice(2, 1314),
        new Uint8Array(getAddressEncoder().encode(mlDsaSigner.address)),
      ),
    ).toBe(true);
    expect(signed.slice(-65)).toEqual(unsignedSlot);

    const [byBoth] = await signTransaction({
      account: {address: ed25519Signer.address},
      transaction: signed,
    });
    const fullySigned = byBoth!.signedTransaction;
    expect(fullySigned.slice(0, -65)).toEqual(signed.slice(0, -65));
    expect(
      await verifySignature(
        ed25519Signer.keyPair.publicKey,
        signatureBytes(fullySigned.slice(-64)),
        messageBytes,
      ),
    ).toBe(true);
  });

  it.each(['legacy', 0, 1] as const)(
    'rejects a %s transaction, which carries no typed signatures',
    async version => {
      const {mlDsaSigner, wallet} = await mixedWallet();
      const transaction = getTransactionEncoder().encode(
        compileTransaction(
          pipe(
            createTransactionMessage({version}),
            message =>
              setTransactionMessageFeePayer(mlDsaSigner.address, message),
            message =>
              setTransactionMessageLifetimeUsingBlockhash(
                {
                  blockhash: '11111111111111111111111111111111' as Blockhash,
                  lastValidBlockHeight: 0n,
                },
                message,
              ),
          ),
        ),
      );
      await expect(
        wallet.features['solana:signTransaction']!.signTransaction({
          account: {address: mlDsaSigner.address},
          transaction: new Uint8Array(transaction),
        }),
      ).rejects.toThrow('can only sign v2 transactions');
    },
  );

  it('summarizes a v2 transaction', async () => {
    const signer = await createMlDsa44Signer(SEED);
    const {approvals, wallet} = await createTestWallet({
      features: ['solana:signTransaction', 'solana:typedSigner'],
      mode: 'manual',
      signers: [signer],
      supportedTransactionVersions: [2],
    });
    void wallet.features['solana:signTransaction']!.signTransaction({
      account: {address: signer.address},
      transaction: v2Transaction(signer.address).wire,
    });
    expect(approvals.pending()[0]!.inputs).toEqual([
      {
        account: signer.address,
        feePayer: signer.address,
        instructions: 1,
        programs: [MEMO_PROGRAM],
        version: 2,
      },
    ]);
  });

  it('returns the padded transaction ID of a v2 transaction it sends', async () => {
    const {mlDsaSigner, wallet} = await mixedWallet();
    let transactionId: string | undefined;
    vi.stubGlobal('fetch', (_url: string, {body}: {body: string}) => {
      const sent = Buffer.from(JSON.parse(body).params[0], 'base64');
      transactionId = getSignatureFromTransaction(
        getTransactionDecoder().decode(sent),
      );
      return Promise.resolve(
        Response.json({id: 1, jsonrpc: '2.0', result: transactionId}),
      );
    });
    const [output] = await wallet.features[
      'solana:signAndSendTransaction'
    ]!.signAndSendTransaction({
      account: {address: mlDsaSigner.address},
      transaction: v2Transaction(mlDsaSigner.address).wire,
    });
    expect(transactionId).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(output!.signature).toString('hex')).toBe(
      transactionId + 'ff'.repeat(32),
    );
  });

  it.each([
    [
      'a base58 signature',
      '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW',
    ],
    ['a short hex string', 'ab'.repeat(31)],
  ])('rejects %s as the ID of a v2 transaction', async (_, result) => {
    const {mlDsaSigner, wallet} = await mixedWallet();
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({result})));
    await expect(
      wallet.features['solana:signAndSendTransaction']!.signAndSendTransaction({
        account: {address: mlDsaSigner.address},
        transaction: v2Transaction(mlDsaSigner.address).wire,
      }),
    ).rejects.toThrow('invalid v2 transaction ID');
  });

  it('sends nothing when it rejects one transaction of a batch', async () => {
    const {mlDsaSigner, wallet} = await mixedWallet();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const account = {address: mlDsaSigner.address};
    await expect(
      wallet.features['solana:signAndSendTransaction']!.signAndSendTransaction(
        {account, transaction: v2Transaction(mlDsaSigner.address).wire},
        {
          account,
          transaction: new Uint8Array(
            getTransactionEncoder().encode(
              compileTransaction(memoTransactionMessage(mlDsaSigner.address)),
            ),
          ),
        },
      ),
    ).rejects.toThrow('can only sign v2 transactions');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('versions the transaction features by the transactions they accept', async () => {
    const {wallet} = await mixedWallet();
    const {wallet: v0Wallet} = await createTestWallet({
      features: ['solana:signTransaction', 'solana:signAndSendTransaction'],
    });
    for (const feature of [
      'solana:signTransaction',
      'solana:signAndSendTransaction',
    ] as const) {
      expect(wallet.features[feature]!.version).toBe('2.0.0');
      expect(v0Wallet.features[feature]!.version).toBe('1.0.0');
    }
  });

  it('versions the message features by the schemes of its accounts', async () => {
    const {wallet} = await mixedWallet();
    const {wallet: ed25519Wallet} = await createTestWallet({
      features: TEST_WALLET_FEATURES,
    });
    expect(wallet.features['solana:signIn']!.version).toBe('2.0.0');
    expect(wallet.features['solana:signOffchainMessage']).toMatchObject({
      supportedMessageVersions: [1, 2],
      version: '2.0.0',
    });
    expect(ed25519Wallet.features['solana:signIn']!.version).toBe('1.1.0');
    expect(ed25519Wallet.features['solana:signOffchainMessage']).toMatchObject({
      supportedMessageVersions: [1],
      version: '1.0.0',
    });
  });

  it('rejects raw and version 1 messages for the ML-DSA-44 account', async () => {
    const {mlDsaSigner, wallet} = await mixedWallet();
    const account = {address: mlDsaSigner.address};
    const error = 'can only sign version 2 offchain messages';
    await expect(
      wallet.features['solana:signMessage']!.signMessage({
        account,
        message: new TextEncoder().encode('gm'),
      }),
    ).rejects.toThrow(error);
    await expect(
      wallet.features['solana:signIn']!.signIn({
        address: mlDsaSigner.address,
        domain: 'example.com',
        useOffchainMessage: {messageVersion: 1},
      }),
    ).rejects.toThrow(error);
    await expect(
      wallet.features['solana:signOffchainMessage']!.signOffchainMessage({
        account,
        message: 'gm',
        messageVersion: 1,
        requiredSigners: [addressBytes(mlDsaSigner.address)],
      }),
    ).rejects.toThrow(error);
  });

  it('signs in either kind of account with a version 2 offchain message', async () => {
    const {ed25519Signer, mlDsaSigner, wallet} = await mixedWallet();
    const input = {
      domain: 'example.com',
      statement: 'gm',
      useOffchainMessage: {messageVersion: 2},
    } as const;
    const [mlDsa, ed25519] = await wallet.features['solana:signIn']!.signIn(
      {...input, address: mlDsaSigner.address},
      {...input, address: ed25519Signer.address},
    );
    for (const [output, signer, signatureType] of [
      [mlDsa!, mlDsaSigner, 'ml-dsa-44'],
      [ed25519!, ed25519Signer, 'ed25519'],
    ] as const) {
      expect(output.account.address).toBe(signer.address);
      expect(output.signatureType).toBe(signatureType);
      expect(output.signedMessageFormat).toEqual({
        kind: 'offchainMessage',
        messageVersion: 2,
      });
      expect(Buffer.from(output.signedMessage).toString('hex')).toBe(
        'ff736f6c616e61206f6666636861696e0201' +
          Buffer.from(addressBytes(signer.address)).toString('hex') +
          Buffer.from(
            `example.com wants you to sign in with your Solana account:\n${signer.address}\n\ngm`,
          ).toString('hex'),
      );
    }
    expect(mlDsa!.signature).toHaveLength(2420);
    expect(
      await ML_DSA_44.verify(
        mlDsa!.signature,
        mlDsa!.signedMessage,
        new Uint8Array(mlDsaSigner.publicKey),
        addressBytes(mlDsaSigner.address),
      ),
    ).toBe(true);
    expect(
      await verifySignature(
        ed25519Signer.keyPair.publicKey,
        signatureBytes(ed25519!.signature),
        ed25519!.signedMessage,
      ),
    ).toBe(true);
  });

  it.each([
    [1, 'ed25519Signer'],
    [2, 'mlDsaSigner'],
  ] as const)(
    'signs in a version %s request with the first account that can sign it',
    async (messageVersion, expected) => {
      const signers = await mixedWallet();
      const [output] = await signers.wallet.features['solana:signIn']!.signIn({
        domain: 'example.com',
        useOffchainMessage: {messageVersion},
      });
      expect(output!.account.address).toBe(signers[expected].address);
    },
  );

  it.each([
    ['no `useOffchainMessage`', undefined],
    ['message version 3', {messageVersion: 3 as 2}],
  ])('rejects a sign-in with %s', async (_, useOffchainMessage) => {
    const {ed25519Signer, mlDsaSigner, wallet} = await mixedWallet();
    for (const {address} of [ed25519Signer, mlDsaSigner]) {
      await expect(
        wallet.features['solana:signIn']!.signIn({
          address,
          domain: 'example.com',
          useOffchainMessage,
        }),
      ).rejects.toThrow('requires `useOffchainMessage`');
    }
  });

  it('rejects a sign-in when no account can sign the requested version', async () => {
    const {approvals, wallet} = await createTestWallet({
      features: ['solana:signIn', 'solana:typedSigner'],
      mode: 'manual',
      signers: [await createMlDsa44Signer(SEED)],
      supportedTransactionVersions: [2],
    });
    await expect(
      wallet.features['solana:signIn']!.signIn({
        domain: 'example.com',
        useOffchainMessage: {messageVersion: 1},
      }),
    ).rejects.toThrow('No test wallet account can sign this sign-in request.');
    expect(approvals.pending()).toEqual([]);
  });

  it('signs a version 1 offchain message with the Ed25519 account', async () => {
    const {ed25519Signer, wallet} = await mixedWallet();
    const [output] = await wallet.features[
      'solana:signOffchainMessage'
    ]!.signOffchainMessage({
      account: {address: ed25519Signer.address},
      message: 'gm',
      messageVersion: 1,
      requiredSigners: [addressBytes(ed25519Signer.address)],
    });
    expect(output!.signatureType).toBe('ed25519');
    expect(
      getOffchainMessageV1Decoder().decode(output!.signedOffchainMessage),
    ).toMatchObject({content: 'gm', version: 1});
  });

  /** A signer address that no wallet account has. */
  const otherSigner = (index: number) => {
    const bytes = new Uint8Array(32);
    bytes[0] = index;
    return bytes;
  };
  const signersError = '1 to 255 distinct 32-byte addresses';
  const messageError = 'non-empty, well-formed';

  it.each<
    [
      string,
      (own: Uint8Array) => {
        message?: string;
        messageVersion?: 2;
        requiredSigners?: Uint8Array[];
      },
      string,
    ]
  >([
    ['no signers', () => ({requiredSigners: []}), signersError],
    [
      '256 signers',
      own => ({
        requiredSigners: [
          own,
          ...Array.from({length: 255}, (_, index) => otherSigner(index)),
        ],
      }),
      signersError,
    ],
    [
      'a 31-byte signer',
      own => ({requiredSigners: [own, new Uint8Array(31)]}),
      signersError,
    ],
    ['a repeated signer', own => ({requiredSigners: [own, own]}), signersError],
    [
      'signers without the account',
      () => ({requiredSigners: [otherSigner(1)]}),
      '`requiredSigners` must include',
    ],
    ['an empty message', () => ({message: ''}), messageError],
    ['an unpaired surrogate', () => ({message: 'g\ud800m'}), messageError],
    [
      'message version 3',
      () => ({messageVersion: 3 as 2}),
      'Unsupported offchain message version 3.',
    ],
    [
      'no message version',
      () => ({messageVersion: undefined}),
      'Unsupported offchain message version undefined.',
    ],
  ])('rejects an offchain message with %s', async (_, override, error) => {
    const {mlDsaSigner, wallet} = await mixedWallet();
    const own = addressBytes(mlDsaSigner.address);
    await expect(
      wallet.features['solana:signOffchainMessage']!.signOffchainMessage({
        account: {address: mlDsaSigner.address},
        message: 'gm',
        messageVersion: 2,
        requiredSigners: [own],
        ...override(own),
      }),
    ).rejects.toThrow(error);
  });

  it.each([
    [
      'signers without the account',
      () => [otherSigner(1)],
      '`requiredSigners` must include',
    ],
    [
      'a 1,312-byte signer',
      (own: Uint8Array) => {
        const long = new Uint8Array(1312);
        long.set(own);
        return [long];
      },
      signersError,
    ],
  ])(
    'rejects a version 1 offchain message with %s',
    async (_, requiredSigners, error) => {
      const {ed25519Signer, wallet} = await mixedWallet();
      await expect(
        wallet.features['solana:signOffchainMessage']!.signOffchainMessage({
          account: {address: ed25519Signer.address},
          message: 'gm',
          messageVersion: 1,
          requiredSigners: requiredSigners(addressBytes(ed25519Signer.address)),
        }),
      ).rejects.toThrow(error);
    },
  );

  it('signs a version 2 offchain message with 255 signers', async () => {
    const {mlDsaSigner, wallet} = await mixedWallet();
    const [output] = await wallet.features[
      'solana:signOffchainMessage'
    ]!.signOffchainMessage({
      account: {address: mlDsaSigner.address},
      message: 'gm \u{1F600}',
      messageVersion: 2,
      requiredSigners: [
        addressBytes(mlDsaSigner.address),
        ...Array.from({length: 254}, (_, index) => otherSigner(index)),
      ],
    });
    expect(output!.signedOffchainMessage[17]).toBe(255);
    expect(output!.signatureType).toBe('ml-dsa-44');
  });

  it.each([1, 2] as const)(
    'signs a version %s sign-in message only for the domain of the page',
    async messageVersion => {
      vi.stubGlobal('window', {location: {host: 'app.test'}});
      const {ed25519Signer, wallet} = await mixedWallet();
      const sign = (domain: string) =>
        wallet.features['solana:signOffchainMessage']!.signOffchainMessage({
          account: {address: ed25519Signer.address},
          message: `${domain} wants you to sign in with your Solana account:\n${ed25519Signer.address}`,
          messageVersion,
          requiredSigners: [addressBytes(ed25519Signer.address)],
        });
      await expect(sign('evil.test')).rejects.toThrow('another domain');
      await expect(sign('app.test')).resolves.toHaveLength(1);
    },
  );
});

describe('sign-in and offchain message requests in manual mode', () => {
  /** An ML-DSA-44 wallet and an Ed25519-only wallet that hold every request. */
  async function manualMessageWallets() {
    const features = [
      'solana:signIn',
      'solana:signOffchainMessage',
      'solana:typedSigner',
    ] as const;
    const mlDsaSigner = await createMlDsa44Signer(SEED);
    const ed25519Signer = await generateKeyPairSigner();
    const mlDsa = await createTestWallet({
      features,
      mode: 'manual',
      signers: [mlDsaSigner],
      supportedTransactionVersions: [2],
    });
    const ed25519 = await createTestWallet({
      features,
      mode: 'manual',
      signers: [ed25519Signer],
    });
    return {ed25519, ed25519Signer, mlDsa, mlDsaSigner};
  }

  it('rejects an invalid sign-in without asking for approval', async () => {
    const {ed25519, mlDsa, mlDsaSigner} = await manualMessageWallets();
    const invalid = [
      [
        mlDsa,
        {address: mlDsaSigner.address, messageVersion: 1},
        'can only sign version 2',
      ],
      [
        ed25519,
        {address: MEMO_PROGRAM, messageVersion: 1},
        'Unknown test wallet account',
      ],
    ] as const;
    for (const [
      {approvals, wallet},
      {address, messageVersion},
      error,
    ] of invalid) {
      const signing = wallet.features['solana:signIn']!.signIn({
        address,
        domain: 'example.com',
        useOffchainMessage: {messageVersion},
      });
      expect(approvals.pending()).toEqual([]);
      await expect(signing).rejects.toThrow(error);
    }
  });

  it('rejects an invalid offchain message without asking for approval', async () => {
    const {ed25519, ed25519Signer, mlDsa, mlDsaSigner} =
      await manualMessageWallets();
    const own = addressBytes(ed25519Signer.address);
    const invalid = [
      [
        mlDsa,
        {
          account: {address: mlDsaSigner.address},
          message: '',
          messageVersion: 2,
          requiredSigners: [addressBytes(mlDsaSigner.address)],
        },
        'non-empty, well-formed',
      ],
      [
        ed25519,
        {
          account: {address: ed25519Signer.address},
          message: 'gm',
          messageVersion: 1,
          requiredSigners: [own, own],
        },
        'no more than once',
      ],
    ] as const;
    for (const [{approvals, wallet}, request, error] of invalid) {
      const signing =
        wallet.features['solana:signOffchainMessage']!.signOffchainMessage(
          request,
        );
      expect(approvals.pending()).toEqual([]);
      await expect(signing).rejects.toThrow(error);
    }
  });

  it('shows the approver the message version', async () => {
    const {mlDsa, mlDsaSigner} = await manualMessageWallets();
    const {approvals, wallet} = mlDsa;
    const account = mlDsaSigner.address;
    void wallet.features['solana:signIn']!.signIn({
      domain: 'example.com',
      useOffchainMessage: {messageVersion: 2},
    });
    void wallet.features['solana:signOffchainMessage']!.signOffchainMessage({
      account: {address: account},
      message: 'gm',
      messageVersion: 2,
      requiredSigners: [addressBytes(account)],
    });
    expect(approvals.pending().map(({inputs}) => inputs)).toEqual([
      [
        {
          account,
          domain: 'example.com',
          messageVersion: 2,
          statement: undefined,
        },
      ],
      [{account, message: 'gm', messageVersion: 2}],
    ]);
  });

  it('connects the accounts of a signed-in ML-DSA-44 wallet', async () => {
    const {mlDsa, mlDsaSigner} = await manualMessageWallets();
    const {approvals, wallet} = mlDsa;
    const {getTypedSigner} = wallet.features['solana:typedSigner']!;
    const signing = wallet.features['solana:signIn']!.signIn({
      domain: 'example.com',
      useOffchainMessage: {messageVersion: 2},
    });
    expect(wallet.accounts).toEqual([]);
    approvals.approve(1);
    const [output] = await signing;
    expect(wallet.accounts).toEqual([output!.account]);
    expect(getTypedSigner(output!.account.address)).toMatchObject({
      address: mlDsaSigner.address,
      signatureScheme: 'ml-dsa-44',
    });
  });
});

describe('createTestWallet with only Ed25519 signers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function ed25519Wallet() {
    const {signers, wallet} = await createTestWallet({
      features: ['solana:signIn', 'solana:signOffchainMessage'],
    });
    return {address: signers[0]!.address, wallet};
  }

  it('signs in with raw Sign In With Solana', async () => {
    const {address, wallet} = await ed25519Wallet();
    const [output] = await wallet.features['solana:signIn']!.signIn({
      domain: 'example.com',
    });
    expect(Object.keys(output!).sort()).toEqual([
      'account',
      'signature',
      'signedMessage',
    ]);
    expect(new TextDecoder().decode(output!.signedMessage)).toBe(
      `example.com wants you to sign in with your Solana account:\n${address}`,
    );
    expect(wallet.accounts).toEqual([]);
  });

  it('signs a version 1 sign-in when asked for version 2', async () => {
    const {wallet} = await ed25519Wallet();
    const [output] = await wallet.features['solana:signIn']!.signIn({
      domain: 'example.com',
      useOffchainMessage: {messageVersion: 2},
    });
    expect(Object.keys(output!).sort()).toEqual([
      'account',
      'signature',
      'signedMessage',
      'signedMessageFormat',
    ]);
    expect(output!.signedMessageFormat!.messageVersion).toBe(1);
    expect(
      getOffchainMessageV1Decoder().decode(output!.signedMessage).version,
    ).toBe(1);
  });

  it('signs a version 1 offchain message that signs in to another domain', async () => {
    vi.stubGlobal('window', {location: {host: 'app.test'}});
    const {address, wallet} = await ed25519Wallet();
    const message = `evil.test wants you to sign in with your Solana account:\n${address}`;
    const [output] = await wallet.features[
      'solana:signOffchainMessage'
    ]!.signOffchainMessage({
      account: {address},
      message,
      messageVersion: 2,
      requiredSigners: [addressBytes(address)],
    });
    expect(Object.keys(output!).sort()).toEqual([
      'signature',
      'signedOffchainMessage',
    ]);
    expect(
      getOffchainMessageV1Decoder().decode(output!.signedOffchainMessage),
    ).toMatchObject({content: message, version: 1});
  });
});

describe('offchain message version 2 test vectors', () => {
  const ed25519Address = 'AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9';
  const mlDsaAddress = 'Cnbr6hE4vrzQ4qKEJvHpUERPiDBKDE1EfWBtG7yX6K7E';
  const ed25519Bytes =
    '8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c';
  const mlDsaBytes =
    'af1f17fbaeaab03c39962a153fcf62d58d5cf8910dac6a0c8a7f4b73a7a42199';
  const header = 'ff736f6c616e61206f6666636861696e02';
  const content = '48656c6c6f2c20776f726c6421';

  it.each([
    {
      message: `${header}01${ed25519Bytes}${content}`,
      name: 'the Ed25519 signer',
      requiredSigners: [ed25519Bytes],
      signature:
        '5f1633894e5608fb7be3ba42682448470dc9ca9a070ca907d6f7bc936d59422a' +
        'b0dfdc874ed58a79c6c6e7964fc084309bb3e030507186b57bb6a43a824dda09',
    },
    {
      message: `${header}01${mlDsaBytes}${content}`,
      name: 'the ML-DSA-44 signer',
      requiredSigners: [mlDsaBytes],
    },
    {
      message: `${header}02${ed25519Bytes}${mlDsaBytes}${content}`,
      name: 'both signers',
      requiredSigners: [mlDsaBytes, ed25519Bytes],
      signature:
        'e93931604a9de32ff5369b86a281da7743492f640511e274896e37df61254bdf' +
        '5af0598d50a262c7137a3b5a914abb99dce826f2c7bba6ea0150490b8723c504',
    },
  ])(
    'signs the message of $name',
    async ({message, requiredSigners, signature}) => {
      const ed25519Signer = await createKeyPairSignerFromPrivateKeyBytes(
        new Uint8Array(32).fill(1),
      );
      const mlDsaSigner = await createMlDsa44Signer(new Uint8Array(32).fill(2));
      expect(ed25519Signer.address).toBe(ed25519Address);
      expect(mlDsaSigner.address).toBe(mlDsaAddress);
      expect(mlDsaSigner.bump).toBe(254);
      const {wallet} = await createTestWallet({
        features: ['solana:signOffchainMessage', 'solana:typedSigner'],
        signers: [ed25519Signer, mlDsaSigner],
        supportedTransactionVersions: [2],
      });
      const signing = [
        [ed25519Address, ed25519Bytes],
        [mlDsaAddress, mlDsaBytes],
      ].filter(([, bytes]) => requiredSigners.includes(bytes!));
      for (const [account] of signing) {
        const [output] = await wallet.features[
          'solana:signOffchainMessage'
        ]!.signOffchainMessage({
          account: {address: account!},
          message: 'Hello, world!',
          messageVersion: 2,
          requiredSigners: requiredSigners.map(
            bytes => new Uint8Array(Buffer.from(bytes, 'hex')),
          ),
        });
        const signed = output!.signedOffchainMessage;
        expect(Buffer.from(signed).toString('hex')).toBe(message);
        if (account === ed25519Address) {
          expect(Buffer.from(output!.signature).toString('hex')).toBe(
            signature,
          );
        } else {
          expect(output!.signature).toHaveLength(2420);
          expect(
            await ML_DSA_44.verify(
              output!.signature,
              signed,
              new Uint8Array(mlDsaSigner.publicKey),
              addressBytes(mlDsaSigner.address),
            ),
          ).toBe(true);
        }
      }
    },
  );
});
