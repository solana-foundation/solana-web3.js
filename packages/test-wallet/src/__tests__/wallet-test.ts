import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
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

  it('lists the features that each account supports', async () => {
    const {ed25519Signer, mlDsaSigner, wallet} = await mixedWallet();
    expect(wallet.accounts).toMatchObject([
      {
        address: mlDsaSigner.address,
        features: [
          'solana:signTransaction',
          'solana:signAndSendTransaction',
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

  it('rejects messages for the ML-DSA-44 account', async () => {
    const {mlDsaSigner, wallet} = await mixedWallet();
    const account = {address: mlDsaSigner.address};
    const error = 'cannot sign messages';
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
      }),
    ).rejects.toThrow(error);
    await expect(
      wallet.features['solana:signOffchainMessage']!.signOffchainMessage({
        account,
        message: 'gm',
        requiredSigners: [
          new Uint8Array(getAddressEncoder().encode(mlDsaSigner.address)),
        ],
      }),
    ).rejects.toThrow(error);
  });

  it('signs in with the first account that supports it', async () => {
    const {ed25519Signer, wallet} = await mixedWallet();
    const [output] = await wallet.features['solana:signIn']!.signIn({
      domain: 'example.com',
    });
    expect(output!.account.address).toBe(ed25519Signer.address);
  });

  it('rejects a sign-in when no account supports it', async () => {
    const {wallet} = await createTestWallet({
      features: ['solana:signIn', 'solana:typedSigner'],
      signers: [await createMlDsa44Signer(SEED)],
      supportedTransactionVersions: [2],
    });
    await expect(
      wallet.features['solana:signIn']!.signIn({domain: 'example.com'}),
    ).rejects.toThrow('No test wallet account supports solana:signIn.');
  });
});
