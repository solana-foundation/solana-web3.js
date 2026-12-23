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
  type SignOffchainMessageV2Options,
  type SignOffchainMessageV2Output,
  type SolanaSignInOutput,
  type WalletContextState,
} from '../core.js';
import {standardWallet, testController} from './helpers.js';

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

async function selected(
  wallet: MessageWallet,
  config: Parameters<typeof testController>[1] = {},
) {
  const onError = vi.fn();
  const {wallet: other} = await createTestWallet({
    features: ['standard:connect', 'standard:disconnect'],
    name: 'Other wallet',
  });
  const owner = testController(wallet, {
    onError,
    wallets: [wallet, other],
    ...config,
  });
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

/** Lets the wallet sign, then changes what the application passed in, before the output is read. */
function afterSigning<TFeature, TMethod extends keyof TFeature>(
  feature: TFeature,
  method: TMethod,
  change: () => void,
) {
  answer(feature, method, outputs => {
    change();
    return outputs;
  });
}

/** Keeps the sign-in prompt of the wallet open until the returned function is called. */
function holdSignIn(wallet: MessageWallet) {
  const feature = wallet.features['solana:signIn']!;
  const {signIn} = feature;
  let release = () => {};
  vi.spyOn(feature, 'signIn').mockImplementationOnce(
    async (...inputs: any[]) => {
      await new Promise<void>(resolve => (release = resolve));
      return await signIn(...inputs);
    },
  );
  return () => release();
}

function hideTypedSigners(wallet: MessageWallet) {
  vi.spyOn(
    wallet.features['solana:typedSigner']!,
    'getTypedSigner',
  ).mockReturnValue(undefined);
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
    [
      'a signature that is not bytes',
      ([output]: any[]) => [{...output, signature: [...output.signature]}],
    ],
    [
      'a signed message that is not bytes',
      ([output]: any[]) => [
        {...output, signedOffchainMessage: [...output.signedOffchainMessage]},
      ],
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

  it.each([0, 3, '2', null])(
    'rejects version %o before calling the wallet',
    async version => {
      const {owner, wallet} = await connected('Ed25519');
      const sign = vi.spyOn(
        wallet.features['solana:signOffchainMessage']!,
        'signOffchainMessage',
      );
      await expect(
        owner.getSnapshot().signOffchainMessage!('hello', {version} as never),
      ).rejects.toMatchObject({
        message: 'The offchain message version must be 1 or 2.',
        name: 'WalletSignOffchainMessageError',
      });
      expect(sign).not.toHaveBeenCalled();
    },
  );

  it('rejects a version 1 message when the typed signer does not match the account', async () => {
    const wallet = await messageWallet('Ed25519');
    hideTypedSigners(wallet);
    const sign = vi.spyOn(
      wallet.features['solana:signOffchainMessage']!,
      'signOffchainMessage',
    );
    const {owner} = await selected(wallet);
    await owner.connect();
    await expect(
      owner.getSnapshot().signOffchainMessage!('hello'),
    ).rejects.toMatchObject({
      message:
        "The wallet's typed signer does not match the connected account.",
      name: 'WalletNotReadyError',
    });
    expect(sign).not.toHaveBeenCalled();
  });

  it('checks the output against the required signers as they were passed', async () => {
    const {owner, wallet} = await connected();
    const requiredSigners = [
      addressBytes(mlDsaSigner.address),
      addressBytes(edSigner.address),
    ];
    afterSigning(
      wallet.features['solana:signOffchainMessage']!,
      'signOffchainMessage',
      () => requiredSigners[1]!.fill(0),
    );
    await expect(
      owner.getSnapshot().signOffchainMessage!('hello', {
        requiredSigners,
        version: 2,
      }),
    ).resolves.toMatchObject({signatureType: 'ml-dsa-44'});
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
    'signs in an %s account with a version %i offchain message and selects it',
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
      expect(connect).not.toHaveBeenCalled();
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
    ['a signature that is not bytes', 2, o => ({signature: [...o.signature]})],
    [
      'a signed message that is not bytes',
      1,
      o => ({signedMessage: [...o.signedMessage]}),
    ],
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

  describe.each([
    'disconnected',
    'connected to another wallet',
    'connected to another account of the wallet',
  ])('starting %s', start => {
    async function recorded() {
      const storage = {
        getItem: vi.fn(() => null),
        removeItem: vi.fn(),
        setItem: vi.fn(),
      };
      const context = await selected(await messageWallet('Ed25519'), {
        autoConnect: false,
        storage,
      });
      const {other, owner, wallet} = context;
      if (start === 'connected to another wallet') owner.select(other.name);
      if (start !== 'disconnected') await owner.connect();
      owner.select(wallet.name);
      const calls = [other, wallet].flatMap(({features}) => [
        vi.spyOn(features['standard:connect']!, 'connect'),
        vi.spyOn(features['standard:disconnect']!, 'disconnect'),
      ]);
      storage.setItem.mockClear();
      storage.removeItem.mockClear();
      const before = owner.getSnapshot();
      const snapshots: WalletContextState[] = [];
      owner.subscribe(() => snapshots.push(owner.getSnapshot()));
      const signIn = () =>
        owner.getSnapshot().signIn!({
          ...input,
          address: mlDsaSigner.address,
          useOffchainMessage: {messageVersion: 2},
        });
      return {...context, before, calls, signIn, snapshots, storage};
    }

    it('selects the account in one step after a sign-in', async () => {
      const {calls, owner, signIn, snapshots, storage, wallet} =
        await recorded();
      const output = await signIn();
      expect(snapshots).toEqual([owner.getSnapshot()]);
      expect(snapshots[0]).toMatchObject({
        account: output.account,
        address: mlDsaSigner.address,
        status: 'connected',
        wallet: {adapter: {name: wallet.name}},
      });
      expect(storage.setItem).toHaveBeenCalledTimes(1);
      expect(storage.removeItem).not.toHaveBeenCalled();
      for (const call of calls) expect(call).not.toHaveBeenCalled();
    });

    it.each(['the wallet refuses', 'the output does not verify'])(
      'changes nothing when %s',
      async failure => {
        const {before, calls, owner, signIn, snapshots, storage, wallet} =
          await recorded();
        const feature = wallet.features['solana:signIn']!;
        if (failure === 'the wallet refuses') {
          vi.spyOn(feature, 'signIn').mockRejectedValueOnce(
            new Error('Sign-in declined'),
          );
        } else {
          answer(feature, 'signIn', ([output]) => [
            {...output, signature: flip(output.signature)},
          ]);
        }
        await expect(signIn()).rejects.toBeInstanceOf(WalletSignInError);
        expect(snapshots).toEqual([]);
        expect(owner.getSnapshot()).toBe(before);
        expect(storage.setItem).not.toHaveBeenCalled();
        expect(storage.removeItem).not.toHaveBeenCalled();
        for (const call of calls) expect(call).not.toHaveBeenCalled();
      },
    );
  });

  it('rejects as superseded when disconnected while the wallet signs', async () => {
    const wallet = await messageWallet();
    const release = holdSignIn(wallet);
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

  it('reports nothing for a superseded sign-in of a wallet that has no accounts left', async () => {
    const wallet = await messageWallet();
    const release = holdSignIn(wallet);
    const {onError, owner} = await selected(wallet);
    const pending = owner.getSnapshot().signIn!({
      ...input,
      useOffchainMessage: {messageVersion: 2},
    });
    await owner.disconnect();
    vi.spyOn(wallet, 'accounts', 'get').mockReturnValue([]);
    release();
    await expect(pending).rejects.toMatchObject({name: 'AbortError'});
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    [
      'another account',
      (accounts: MessageWallet['accounts']) => accounts.slice(1),
    ],
    ['no account', () => []],
  ])(
    'rejects when the wallet changes to %s while the account is selected',
    async (_, remaining) => {
      const wallet = await messageWallet();
      const events = wallet.features['standard:events']!;
      const {on} = events;
      let emitChange = () => {};
      // The plugin subscribes when the controller is created.
      vi.spyOn(events, 'on').mockImplementation((event, listener) => {
        emitChange = listener as () => void;
        return on(event, listener);
      });
      const {onError, owner} = await selected(wallet);
      const typed = wallet.features['solana:typedSigner']!;
      const {getTypedSigner} = typed;
      let reading = false;
      vi.spyOn(typed, 'getTypedSigner').mockImplementation(address => {
        if (reading) {
          reading = false;
          const accounts = remaining(wallet.accounts);
          vi.spyOn(wallet, 'accounts', 'get').mockReturnValue(accounts);
          emitChange();
        }
        return getTypedSigner(address);
      });
      let changed = false;
      owner.subscribe(() => {
        reading = !changed;
        changed = true;
        owner.getSnapshot();
      });
      await expect(
        owner.getSnapshot().signIn!({
          ...input,
          useOffchainMessage: {messageVersion: 2},
        }),
      ).rejects.toMatchObject({
        message: "The wallet's sign-in output does not match the request.",
        name: 'WalletSignInError',
      });
      expect(owner.getSnapshot().address).not.toBe(mlDsaSigner.address);
      expect(onError).toHaveBeenCalledOnce();
    },
  );

  it('rejects when the wallet overwrites its key while the output is verified', async () => {
    const signer = await createMlDsa44Signer(new Uint8Array(32).fill(4));
    const wallet = await messageWallet('ML-DSA-44', {signers: [signer]});
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let during: {mockRestore(): void} | undefined;
    afterSigning(wallet.features['solana:signIn']!, 'signIn', () => {
      const {publicKey} = wallet.accounts[0]!;
      during = vi
        .spyOn(crypto.subtle, 'digest')
        .mockImplementationOnce(async (...inputs) => {
          (publicKey as Uint8Array).fill(7);
          return await digest(...inputs);
        });
    });
    const {owner} = await selected(wallet);
    await expect(
      owner.getSnapshot().signIn!({
        ...input,
        useOffchainMessage: {messageVersion: 2},
      }),
    ).rejects.toMatchObject({
      message: "The wallet's sign-in output does not match the request.",
      name: 'WalletSignInError',
    });
    during!.mockRestore();
  });

  it('keeps the wallet of a restored session selected after it signs in with another account', async () => {
    const wallet = await messageWallet('Ed25519');
    const {accounts} = await wallet.features['standard:connect']!.connect();
    // The wallet exposes the second account only once it signs in with it, without a `change` event.
    const exposed = vi
      .spyOn(wallet, 'accounts', 'get')
      .mockReturnValue(accounts.slice(0, 1));
    afterSigning(wallet.features['solana:signIn']!, 'signIn', () =>
      exposed.mockRestore(),
    );
    const owner = testController(wallet, {
      storage: {
        getItem: () => `${wallet.name}:${edSigner.address}`,
        removeItem: () => {},
        setItem: () => {},
      },
    });
    await vi.waitFor(() => expect(owner.getSnapshot().connected).toBe(true));
    await owner.getSnapshot().signIn!({
      ...input,
      address: mlDsaSigner.address,
      useOffchainMessage: {messageVersion: 2},
    });
    expect(owner.getSnapshot()).toMatchObject({
      address: mlDsaSigner.address,
      selectedWallet: {adapter: {name: wallet.name}},
      signIn: expect.any(Function),
      supportsSignInWithOffchainMessageVersion2: true,
    });
    await expect(owner.connect()).resolves.toBeUndefined();
  });

  it('rejects as superseded by a newer connect', async () => {
    const wallet = await messageWallet();
    const release = holdSignIn(wallet);
    const {other, owner} = await selected(wallet);
    const pending = owner.getSnapshot().signIn!({
      ...input,
      useOffchainMessage: {messageVersion: 2},
    });
    owner.select(other.name);
    await owner.connect();
    release();
    await expect(pending).rejects.toMatchObject({name: 'AbortError'});
    expect(owner.getSnapshot().wallet?.adapter.name).toBe(other.name);
  });

  it('rejects as superseded by a newer sign-in of a 1.x wallet', async () => {
    const wallet = await messageWallet();
    const release = holdSignIn(wallet);
    const {wallet: older} = await createTestWallet({
      features: [
        'standard:connect',
        'standard:disconnect',
        'standard:events',
        'solana:signIn',
      ],
      name: 'Older wallet',
    });
    const {owner} = await selected(wallet, {wallets: [wallet, older]});
    owner.select(older.name);
    await owner.connect();
    owner.select(wallet.name);
    const pending = owner.getSnapshot().signIn!({
      ...input,
      useOffchainMessage: {messageVersion: 2},
    });
    owner.select(older.name);
    await owner.getSnapshot().signIn!(input);
    release();
    await expect(pending).rejects.toMatchObject({name: 'AbortError'});
    expect(owner.getSnapshot().wallet?.adapter.name).toBe(older.name);
  });

  it('rejects as superseded when disconnected while the output is verified', async () => {
    const {owner} = await selected(await messageWallet('Ed25519'));
    const verify = crypto.subtle.verify.bind(crypto.subtle);
    const during = vi
      .spyOn(crypto.subtle, 'verify')
      .mockImplementationOnce(async (...inputs) => {
        await owner.disconnect();
        return await verify(...inputs);
      });
    await expect(
      owner.getSnapshot().signIn!({
        ...input,
        useOffchainMessage: {messageVersion: 2},
      }),
    ).rejects.toMatchObject({name: 'AbortError'});
    expect(during).toHaveBeenCalled();
    expect(owner.getSnapshot().connected).toBe(false);
    during.mockRestore();
  });

  it('rejects as superseded when the controller is disposed while the wallet signs', async () => {
    const storage = {
      getItem: vi.fn(() => null),
      removeItem: vi.fn(),
      setItem: vi.fn(),
    };
    const wallet = await messageWallet();
    const release = holdSignIn(wallet);
    const {onError, owner} = await selected(wallet, {
      autoConnect: false,
      storage,
    });
    const pending = owner.getSnapshot().signIn!({
      ...input,
      useOffchainMessage: {messageVersion: 2},
    });
    owner.dispose();
    release();
    await expect(pending).rejects.toMatchObject({name: 'AbortError'});
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('checks the output against the input as it was passed', async () => {
    const wallet = await messageWallet();
    const request = {
      ...input,
      resources: [...input.resources],
      useOffchainMessage: {messageVersion: 2 as const},
    };
    afterSigning(wallet.features['solana:signIn']!, 'signIn', () => {
      request.nonce = 'changed99';
      request.resources.push('https://other.example');
    });
    const {owner} = await selected(wallet);
    await expect(owner.getSnapshot().signIn!(request)).resolves.toMatchObject({
      signatureType: 'ml-dsa-44',
    });
  });

  it('rejects a version 1 message when the typed signer does not match the account', async () => {
    const wallet = await messageWallet('Ed25519');
    hideTypedSigners(wallet);
    const {owner} = await selected(wallet);
    await expect(
      owner.getSnapshot().signIn!({
        ...input,
        useOffchainMessage: {messageVersion: 1},
      }),
    ).rejects.toMatchObject({
      message:
        "The wallet's typed signer does not match the signed-in account.",
      name: 'WalletSignInError',
    });
    expect(owner.getSnapshot().connected).toBe(false);
  });

  it('signs in with a wallet of a later 2.x version', async () => {
    const wallet = await messageWallet();
    Object.assign(wallet.features['solana:signIn']!, {version: '2.1.0'});
    const {owner} = await selected(wallet);
    await expect(
      owner.getSnapshot().signIn!({
        ...input,
        useOffchainMessage: {messageVersion: 2},
      }),
    ).resolves.toMatchObject({signatureType: 'ml-dsa-44'});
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

function signInWallet(version: string) {
  const {wallet} = standardWallet();
  const signIn = vi.fn(async () => []);
  return {
    signIn,
    wallet: {
      ...wallet,
      features: {...wallet.features, 'solana:signIn': {signIn, version}},
    },
  };
}

it.each([
  ['1.0.0', false],
  ['1.1.0', false],
  ['2.0.0', true],
  ['2.1.0', true],
])(
  'reports whether solana:signIn %s signs in with a version 2 offchain message',
  (version, supportsVersion2) => {
    const owner = testController(signInWallet(version).wallet);
    const supported = () =>
      owner.getSnapshot().supportsSignInWithOffchainMessageVersion2;
    expect(supported()).toBe(false);
    owner.select('Lifecycle wallet');
    expect(supported()).toBe(supportsVersion2);
  },
);

it.each(['1.0.0', '1.1.0'])(
  'rejects a version 2 sign-in before calling a wallet with solana:signIn %s',
  async version => {
    const {signIn, wallet} = signInWallet(version);
    const owner = testController(wallet);
    owner.select(wallet.name);
    await expect(
      owner.getSnapshot().signIn!({useOffchainMessage: {messageVersion: 2}}),
    ).rejects.toMatchObject({
      message:
        'This wallet does not sign in with a version 2 offchain message.',
      name: 'WalletSignInError',
    });
    expect(signIn).not.toHaveBeenCalled();
    expect(wallet.features['standard:connect'].connect).not.toHaveBeenCalled();
  },
);

it('types each result by the message version literal', () => {
  const signOffchainMessage = vi.fn() as unknown as NonNullable<
    WalletContextState['signOffchainMessage']
  >;
  const signIn = vi.fn() as unknown as NonNullable<
    WalletContextState['signIn']
  >;
  const options: SignOffchainMessageOptions = {version: 1};
  const version2: SignOffchainMessageV2Options = {version: 2};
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
  expectTypeOf(
    signOffchainMessage('a', {requiredSigners: []}),
  ).resolves.toEqualTypeOf<SignOffchainMessageOutput>();
  expectTypeOf(
    signOffchainMessage('a', version2),
  ).resolves.toEqualTypeOf<SignOffchainMessageV2Output>();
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
