import {
  generateKeyPairSigner,
  getAddressEncoder,
  type Address,
} from '@solana/kit';
import {createMlDsa44Signer, createTestWallet} from '@solana/test-wallet';
import {describe, expect, expectTypeOf, it, vi} from 'vitest';

import {
  verifySignIn,
  verifySignOffchainMessage,
  WalletSignInError,
  type SignInV2Output,
  type SignOffchainMessageOptions,
  type SignOffchainMessageOutput,
  type SignOffchainMessageV2Output,
  type SolanaSignInOutput,
  type WalletContextState,
} from '../core.js';
import {testController} from './helpers.js';

const mlDsaSigner = await createMlDsa44Signer(new Uint8Array(32).fill(2));
const edSigner = await generateKeyPairSigner();
const addressBytes = (address: string) =>
  new Uint8Array(getAddressEncoder().encode(address as Address));
const input = {
  domain: 'example.com',
  nonce: 'abc12345',
  resources: ['https://example.com/terms'],
  statement: 'Please sign in.',
};

const SIGNERS = {Ed25519: edSigner, 'ML-DSA-44': mlDsaSigner};
type Scheme = keyof typeof SIGNERS;

type TestWalletOptions = NonNullable<Parameters<typeof createTestWallet>[0]>;

/** A wallet with `2.0.0` message features whose first account signs with `scheme`. */
async function messageWallet(
  scheme: Scheme = 'ML-DSA-44',
  options: TestWalletOptions = {},
) {
  const {wallet} = await createTestWallet({
    features: [
      'standard:connect',
      'standard:disconnect',
      'standard:events',
      'solana:signIn',
      'solana:signOffchainMessage',
      'solana:typedSigner',
    ],
    signers:
      scheme === 'Ed25519' ? [edSigner, mlDsaSigner] : [mlDsaSigner, edSigner],
    supportedTransactionVersions: [2],
    ...options,
  });
  return wallet;
}

type MessageWallet = Awaited<ReturnType<typeof messageWallet>>;

async function selected(wallet: MessageWallet) {
  const onError = vi.fn();
  const {wallet: other} = await createTestWallet({
    features: ['standard:connect', 'standard:disconnect'],
    name: 'Other wallet',
  });
  const owner = testController(wallet, {onError, wallets: [wallet, other]});
  owner.select(wallet.name);
  return {onError, other, owner, wallet};
}

async function connected(scheme?: Scheme, options?: TestWalletOptions) {
  const context = await selected(await messageWallet(scheme, options));
  await context.owner.connect();
  return context;
}

/** Changes what the wallet returns from one call of a signing method. */
function answer<TFeature, TMethod extends keyof TFeature>(
  feature: TFeature,
  method: TMethod,
  change: (outputs: any[]) => unknown,
) {
  const sign = feature[method] as (...inputs: any[]) => Promise<any[]>;
  vi.spyOn(feature as any, method as string).mockImplementationOnce(
    async (...inputs: any[]) => change([...(await sign(...inputs))]),
  );
}

/** Has the wallet sign something other than what it was asked to. */
function ask<TFeature, TMethod extends keyof TFeature>(
  feature: TFeature,
  method: TMethod,
  change: (input: any) => unknown,
) {
  const sign = feature[method] as (...inputs: any[]) => Promise<any[]>;
  vi.spyOn(feature as any, method as string).mockImplementationOnce(
    async (request: any) => await sign(change(request)),
  );
}

function flip(bytes: Uint8Array) {
  const copy = new Uint8Array(bytes);
  copy[0]! ^= 1;
  return copy;
}

describe('signOffchainMessage() with version 2', () => {
  it.each([
    ['ML-DSA-44', 'ml-dsa-44', 2420],
    ['Ed25519', 'ed25519', 64],
  ] as const)(
    'returns a verified signature of an %s account',
    async (scheme, signatureType, length) => {
      const {owner, wallet} = await connected(scheme);
      const sign = vi.spyOn(
        wallet.features['solana:signOffchainMessage']!,
        'signOffchainMessage',
      );
      const {account, signOffchainMessage, typedSigner} = owner.getSnapshot();
      const output = await signOffchainMessage!('hello', {version: 2});
      expect(Object.keys(output).sort()).toEqual([
        'signature',
        'signatureType',
        'signedOffchainMessage',
      ]);
      expect(output.signatureType).toBe(signatureType);
      expect(output.signature).toHaveLength(length);
      const address = addressBytes(SIGNERS[scheme].address);
      expect(sign).toHaveBeenCalledExactlyOnceWith({
        account: wallet.accounts[0],
        message: 'hello',
        messageVersion: 2,
        requiredSigners: [address],
      });
      expect(
        await verifySignOffchainMessage(
          {
            account: account!,
            message: 'hello',
            messageVersion: 2,
            requiredSigners: [address],
          },
          output,
          typedSigner!,
        ),
      ).toBe(true);
    },
  );

  it('signs for several signers', async () => {
    const {owner} = await connected();
    const {account, signOffchainMessage, typedSigner} = owner.getSnapshot();
    const requiredSigners = [
      addressBytes(edSigner.address),
      addressBytes(mlDsaSigner.address),
    ];
    const output = await signOffchainMessage!('hello', {
      requiredSigners,
      version: 2,
    });
    expect(
      await verifySignOffchainMessage(
        {
          account: account!,
          message: 'hello',
          messageVersion: 2,
          requiredSigners,
        },
        output,
        typedSigner!,
      ),
    ).toBe(true);
  });

  it.each([
    [
      'the account is disconnected',
      {},
      'The connected wallet cannot sign offchain messages.',
    ],
    [
      'the typed signer does not match the account',
      {describe: {bump: 256}},
      "The wallet's typed signer does not match the connected account.",
    ],
    [
      'a required signer is not 32 bytes',
      {requiredSigners: [mlDsaSigner.publicKey]},
      'Required signer public keys must be 32 bytes.',
    ],
    [
      'the wallet does not sign version 2',
      {versions: [1]},
      'The wallet does not support version 2 offchain messages.',
    ],
  ] as [
    string,
    {describe?: object; requiredSigners?: Uint8Array[]; versions?: number[]},
    string,
  ][])(
    'rejects before calling the wallet when %s',
    async (title, setup, message) => {
      const wallet = await messageWallet();
      const feature = wallet.features['solana:signOffchainMessage']!;
      const sign = vi.spyOn(feature, 'signOffchainMessage');
      if (setup.versions) {
        Object.assign(feature, {supportedMessageVersions: setup.versions});
      }
      if (setup.describe) {
        const typed = wallet.features['solana:typedSigner']!;
        const {getTypedSigner} = typed;
        vi.spyOn(typed, 'getTypedSigner').mockImplementation(
          address => ({...getTypedSigner(address), ...setup.describe}) as never,
        );
      }
      const {owner} = await selected(wallet);
      await owner.connect();
      const {signOffchainMessage} = owner.getSnapshot();
      if (title === 'the account is disconnected') await owner.disconnect();
      await expect(
        signOffchainMessage!('hello', {
          requiredSigners: setup.requiredSigners,
          version: 2,
        }),
      ).rejects.toMatchObject({message});
      expect(sign).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, {version: 1}] as const)(
    'rejects an ML-DSA-44 account before calling the wallet with options %o',
    async options => {
      const {owner, wallet} = await connected();
      const sign = vi.spyOn(
        wallet.features['solana:signOffchainMessage']!,
        'signOffchainMessage',
      );
      await expect(
        owner.getSnapshot().signOffchainMessage!('hello', options),
      ).rejects.toMatchObject({
        message: expect.stringContaining('pass `version: 2`'),
        name: 'WalletNotReadyError',
      });
      expect(sign).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'a flipped signature bit',
      ([output]: any[]) => [{...output, signature: flip(output.signature)}],
    ],
    [
      'the wrong signature type',
      ([output]: any[]) => [{...output, signatureType: 'ed25519'}],
    ],
    [
      'no signature type',
      ([output]: any[]) => [{...output, signatureType: undefined}],
    ],
  ])('rejects an output with %s', async (_, change) => {
    const {owner, wallet} = await connected();
    answer(
      wallet.features['solana:signOffchainMessage']!,
      'signOffchainMessage',
      change,
    );
    await expect(
      owner.getSnapshot().signOffchainMessage!('hello', {version: 2}),
    ).rejects.toMatchObject({
      message: expect.stringContaining('does not match the request'),
      name: 'WalletSignOffchainMessageError',
    });
  });

  it.each([0, 2])('rejects %i outputs', async count => {
    const {owner, wallet} = await connected();
    answer(
      wallet.features['solana:signOffchainMessage']!,
      'signOffchainMessage',
      ([output]) => Array.from({length: count}, () => output),
    );
    await expect(
      owner.getSnapshot().signOffchainMessage!('hello', {version: 2}),
    ).rejects.toMatchObject({
      message: expect.stringContaining('exactly one'),
      name: 'WalletSignOffchainMessageError',
    });
  });

  it.each([
    ['another message', (request: any) => ({...request, message: 'other'})],
    [
      'for a signer it added to the request',
      (request: any) => {
        request.requiredSigners.push(addressBytes(edSigner.address));
        return request;
      },
    ],
  ])('rejects a wallet that signs %s', async (_, change) => {
    const {owner, wallet} = await connected();
    ask(
      wallet.features['solana:signOffchainMessage']!,
      'signOffchainMessage',
      change,
    );
    await expect(
      owner.getSnapshot().signOffchainMessage!('hello', {version: 2}),
    ).rejects.toMatchObject({
      message: expect.stringContaining('does not match the request'),
      name: 'WalletSignOffchainMessageError',
    });
  });

  it('returns bytes that the wallet cannot change', async () => {
    const {owner, wallet} = await connected();
    let returned: any;
    answer(
      wallet.features['solana:signOffchainMessage']!,
      'signOffchainMessage',
      outputs => (returned = outputs),
    );
    const output = await owner.getSnapshot().signOffchainMessage!('hello', {
      version: 2,
    });
    const signature = new Uint8Array(output.signature);
    const signedOffchainMessage = new Uint8Array(output.signedOffchainMessage);
    returned[0].signature.fill(0);
    returned[0].signedOffchainMessage.fill(0);
    expect(output.signature).toEqual(signature);
    expect(output.signedOffchainMessage).toEqual(signedOffchainMessage);
  });
});

describe('signIn() with solana:signIn 2.0.0', () => {
  it('reports support for signing in with an offchain message', async () => {
    const {owner} = await selected(await messageWallet());
    expect(owner.getSnapshot().supportsSignInWithOffchainMessage).toBe(true);
    owner.select('Other wallet');
    expect(owner.getSnapshot().supportsSignInWithOffchainMessage).toBe(false);
  });

  it.each([
    ['ML-DSA-44', 2],
    ['Ed25519', 1],
    ['Ed25519', 2],
  ] as const)(
    'signs in an %s account with a version %i offchain message and connects it',
    async (scheme, messageVersion) => {
      const wallet = await messageWallet(
        scheme === 'Ed25519' ? 'ML-DSA-44' : 'Ed25519',
      );
      const connect = vi.spyOn(wallet.features['standard:connect']!, 'connect');
      const {owner} = await selected(wallet);
      const request = {
        ...input,
        address: SIGNERS[scheme].address,
        useOffchainMessage: {messageVersion},
      };
      const output = await owner.getSnapshot().signIn!(request as never);
      const snapshot = owner.getSnapshot();
      expect(snapshot.address).toBe(SIGNERS[scheme].address);
      expect(output.account).toBe(snapshot.account);
      expect(output.signedMessageFormat).toEqual({
        kind: 'offchainMessage',
        messageVersion,
      });
      expect(output.signature).toHaveLength(scheme === 'Ed25519' ? 64 : 2420);
      expect(
        await verifySignIn(request as never, output, snapshot.typedSigner!),
      ).toBe(true);
      expect(connect).toHaveBeenCalledTimes(1);
    },
  );

  it('selects the signed-in account of a wallet that is already connected', async () => {
    const {owner, wallet} = await connected('Ed25519');
    const connect = vi.spyOn(wallet.features['standard:connect']!, 'connect');
    expect(owner.getSnapshot().address).toBe(edSigner.address);
    await owner.getSnapshot().signIn!({
      ...input,
      address: mlDsaSigner.address,
      useOffchainMessage: {messageVersion: 2},
    });
    expect(owner.getSnapshot().address).toBe(mlDsaSigner.address);
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([
    ['no input', undefined],
    ['no `useOffchainMessage`', input],
    ['an unknown version', {...input, useOffchainMessage: {messageVersion: 3}}],
  ])('rejects %s before calling the wallet', async (_, request) => {
    const wallet = await messageWallet();
    const signIn = vi.spyOn(wallet.features['solana:signIn']!, 'signIn');
    const {onError, owner} = await selected(wallet);
    await expect(
      owner.getSnapshot().signIn!(request as never),
    ).rejects.toMatchObject({
      message: expect.stringContaining('only with an offchain message'),
      name: 'WalletSignInError',
    });
    expect(signIn).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect(owner.getSnapshot().connected).toBe(false);
  });

  const tampered: [string, 1 | 2, (output: any) => object][] = [
    ['a flipped signature bit', 2, o => ({signature: flip(o.signature)})],
    ['the wrong signature type', 2, () => ({signatureType: 'ml-dsa-44'})],
    ['no signature type', 1, () => ({signatureType: undefined})],
    ['no signed message format', 1, () => ({signedMessageFormat: undefined})],
    ['an account that it does not have', 2, () => ({account: {address: ''}})],
  ];
  it.each(tampered)(
    'rejects an output with %s',
    async (_, messageVersion, change) => {
      const wallet = await messageWallet();
      answer(wallet.features['solana:signIn']!, 'signIn', ([output]) => [
        {...output, ...change(output)},
      ]);
      const {owner} = await selected(wallet);
      await expect(
        owner.getSnapshot().signIn!({
          ...input,
          address: edSigner.address,
          useOffchainMessage: {messageVersion},
        } as never),
      ).rejects.toBeInstanceOf(WalletSignInError);
      expect(owner.getSnapshot().connected).toBe(false);
    },
  );

  it.each([
    [
      'another version than requested',
      (request: any) => ({
        ...request,
        useOffchainMessage: {messageVersion: 1},
      }),
    ],
    [
      'a nonce it changed in the request',
      (request: any) => {
        request.nonce = 'changed99';
        return request;
      },
    ],
    [
      'resources it changed in the request',
      (request: any) => {
        request.resources.push('https://attacker.example');
        return request;
      },
    ],
  ])('rejects a wallet that signs %s', async (_, change) => {
    const wallet = await messageWallet();
    ask(wallet.features['solana:signIn']!, 'signIn', change);
    const {owner} = await selected(wallet);
    await expect(
      owner.getSnapshot().signIn!({
        ...input,
        address: edSigner.address,
        useOffchainMessage: {messageVersion: 2},
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('does not match the request'),
    });
    expect(owner.getSnapshot().connected).toBe(false);
  });

  it.each([0, 2])('rejects %i outputs without connecting', async count => {
    const wallet = await messageWallet();
    answer(wallet.features['solana:signIn']!, 'signIn', ([output]) =>
      Array.from({length: count}, () => output),
    );
    const connect = vi.spyOn(wallet.features['standard:connect']!, 'connect');
    const {owner} = await selected(wallet);
    await expect(
      owner.getSnapshot().signIn!({
        ...input,
        useOffchainMessage: {messageVersion: 2},
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('exactly one'),
      name: 'WalletSignInError',
    });
    expect(connect).not.toHaveBeenCalled();
  });

  it('rejects an account whose typed signer does not match it', async () => {
    const wallet = await messageWallet();
    const typed = wallet.features['solana:typedSigner']!;
    const {getTypedSigner} = typed;
    vi.spyOn(typed, 'getTypedSigner').mockImplementation(
      address => ({...getTypedSigner(address), bump: 256}) as never,
    );
    const {owner} = await selected(wallet);
    await expect(
      owner.getSnapshot().signIn!({
        ...input,
        useOffchainMessage: {messageVersion: 2},
      }),
    ).rejects.toBeInstanceOf(WalletSignInError);
    expect(owner.getSnapshot().connected).toBe(false);
  });

  describe('after a failed sign-in', () => {
    async function failSignIn(
      {owner, wallet}: Awaited<ReturnType<typeof selected>>,
      address: string,
    ) {
      answer(wallet.features['solana:signIn']!, 'signIn', ([output]) => [
        {...output, signature: flip(output.signature)},
      ]);
      await expect(
        owner.getSnapshot().signIn!({
          ...input,
          address,
          useOffchainMessage: {messageVersion: 2},
        }),
      ).rejects.toBeInstanceOf(WalletSignInError);
    }

    it('disconnects when the adapter was disconnected', async () => {
      const context = await selected(await messageWallet());
      const disconnect = vi.spyOn(
        context.wallet.features['standard:disconnect']!,
        'disconnect',
      );
      await failSignIn(context, mlDsaSigner.address);
      expect(context.owner.getSnapshot()).toMatchObject({
        account: null,
        connected: false,
        selectedWallet: {adapter: {name: context.wallet.name}},
        status: 'disconnected',
      });
      expect(disconnect).toHaveBeenCalledTimes(1);
    });

    it('returns to the account of another wallet', async () => {
      const context = await selected(await messageWallet());
      const {other, owner, wallet} = context;
      owner.select(other.name);
      await owner.connect();
      const {account} = owner.getSnapshot();
      owner.select(wallet.name);
      const disconnect = vi.spyOn(
        other.features['standard:disconnect']!,
        'disconnect',
      );
      await failSignIn(context, mlDsaSigner.address);
      expect(owner.getSnapshot()).toMatchObject({
        status: 'connected',
        wallet: {adapter: {name: other.name}},
      });
      expect(owner.getSnapshot().account).toBe(account);
      expect(disconnect).not.toHaveBeenCalled();
    });

    it('keeps the connection when the wallet refuses to connect', async () => {
      const {other, owner, wallet} = await selected(await messageWallet());
      owner.select(other.name);
      await owner.connect();
      const {account} = owner.getSnapshot();
      owner.select(wallet.name);
      const refusal = new Error('Connect declined');
      vi.spyOn(
        wallet.features['standard:connect']!,
        'connect',
      ).mockRejectedValueOnce(refusal);
      await expect(
        owner.getSnapshot().signIn!({
          ...input,
          useOffchainMessage: {messageVersion: 2},
        }),
      ).rejects.toMatchObject({cause: refusal, name: 'WalletSignInError'});
      expect(owner.getSnapshot().account).toBe(account);
      expect(owner.getSnapshot().status).toBe('connected');
    });

    it('keeps the account of the same wallet', async () => {
      const context = await selected(await messageWallet('Ed25519'));
      await context.owner.connect();
      const {account} = context.owner.getSnapshot();
      const disconnect = vi.spyOn(
        context.wallet.features['standard:disconnect']!,
        'disconnect',
      );
      await failSignIn(context, mlDsaSigner.address);
      expect(context.owner.getSnapshot().account).toBe(account);
      expect(context.owner.getSnapshot().status).toBe('connected');
      expect(disconnect).not.toHaveBeenCalled();
    });
  });

  it('rejects as superseded when disconnected while the wallet signs', async () => {
    const wallet = await messageWallet();
    const feature = wallet.features['solana:signIn']!;
    const {signIn} = feature;
    let release = () => {};
    vi.spyOn(feature, 'signIn').mockImplementationOnce(
      async (...inputs: any[]) => {
        await new Promise<void>(resolve => (release = resolve));
        return await signIn(...inputs);
      },
    );
    const connect = vi.spyOn(wallet.features['standard:connect']!, 'connect');
    const {onError, owner} = await selected(wallet);
    const pending = owner.getSnapshot().signIn!({
      ...input,
      useOffchainMessage: {messageVersion: 2},
    });
    await owner.disconnect();
    release();
    await expect(pending).rejects.toMatchObject({name: 'AbortError'});
    expect(connect).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(owner.getSnapshot().connected).toBe(false);
  });

  it('returns bytes that the wallet cannot change', async () => {
    const wallet = await messageWallet();
    let returned: any;
    answer(wallet.features['solana:signIn']!, 'signIn', outputs => {
      returned = outputs;
      return outputs;
    });
    const {owner} = await selected(wallet);
    const output = await owner.getSnapshot().signIn!({
      ...input,
      useOffchainMessage: {messageVersion: 2},
    });
    const signature = new Uint8Array(output.signature);
    const signedMessage = new Uint8Array(output.signedMessage);
    returned[0].signature.fill(0);
    returned[0].signedMessage.fill(0);
    expect(output.signature).toEqual(signature);
    expect(output.signedMessage).toEqual(signedMessage);
  });
});

it('types each result by the message version literal', () => {
  const signOffchainMessage = vi.fn() as unknown as NonNullable<
    WalletContextState['signOffchainMessage']
  >;
  const signIn = vi.fn() as unknown as NonNullable<
    WalletContextState['signIn']
  >;
  const options: SignOffchainMessageOptions = {version: 1};
  const chosen = 2 as 1 | 2;

  expectTypeOf(
    signOffchainMessage('a', {version: 2}),
  ).resolves.toEqualTypeOf<SignOffchainMessageV2Output>();
  expectTypeOf(
    signOffchainMessage('a'),
  ).resolves.toEqualTypeOf<SignOffchainMessageOutput>();
  expectTypeOf(
    signOffchainMessage('a', options),
  ).resolves.toEqualTypeOf<SignOffchainMessageOutput>();
  // @ts-expect-error -- the version must be a literal, so the result type is known.
  void signOffchainMessage('a', {version: chosen});

  expectTypeOf(
    signIn({useOffchainMessage: {messageVersion: 2}}),
  ).resolves.toEqualTypeOf<SignInV2Output>();
  expectTypeOf(
    signIn({useOffchainMessage: {messageVersion: 1}}),
  ).resolves.toEqualTypeOf<SolanaSignInOutput>();
  expectTypeOf(signIn()).resolves.toEqualTypeOf<SolanaSignInOutput>();
});
