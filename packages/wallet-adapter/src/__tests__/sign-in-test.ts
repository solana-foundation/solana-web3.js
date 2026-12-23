import {
  generateKeyPairSigner,
  getAddressEncoder,
  getOffchainMessageV1Encoder,
  type Address,
  type KeyPairSigner,
} from '@solana/kit';
import {createMlDsa44Signer} from '@solana/test-wallet';
import {createSignInMessageText} from '@solana/wallet-standard-util';
import {beforeAll, describe, expect, it} from 'vitest';

import {verifySignIn} from '../sign-in.js';
import type {SolanaTypedSigner} from '../typed-signer.js';
import type {SignInV2Output} from '../types.js';
import {signBytes} from './helpers.js';

let signer: KeyPairSigner;
let other: KeyPairSigner;
const input = {
  domain: 'example.com',
  nonce: 'abc123',
  statement: 'Please sign in.',
};

beforeAll(async () => {
  [signer, other] = await Promise.all([
    generateKeyPairSigner(),
    generateKeyPairSigner(),
  ]);
});

function account(who: KeyPairSigner) {
  return {
    address: who.address,
    chains: ['solana:devnet' as const],
    features: ['solana:signIn' as const],
    publicKey: new Uint8Array(getAddressEncoder().encode(who.address)),
  };
}

async function offchainOutput({
  by = signer,
  signedBy = by,
  text = createSignInMessageText({...input, address: by.address}),
  signatories = [by.address],
}: {
  by?: KeyPairSigner;
  signedBy?: KeyPairSigner;
  text?: string;
  signatories?: Address[];
} = {}) {
  const signedMessage = new Uint8Array(
    getOffchainMessageV1Encoder().encode({
      content: text,
      requiredSignatories: signatories.map(address => ({address})),
      version: 1,
    }),
  );
  return {
    account: account(by),
    signature: await signBytes(signedBy, signedMessage),
    signedMessage,
    signedMessageFormat: {
      kind: 'offchainMessage' as const,
      messageVersion: 1 as const,
    },
  };
}

describe('verifySignIn', () => {
  it('accepts a valid offchain sign-in', async () => {
    expect(await verifySignIn(input, await offchainOutput())).toBe(true);
  });

  it('accepts an offchain sign-in for the requested address', async () => {
    const output = await offchainOutput();
    expect(
      await verifySignIn({...input, address: signer.address}, output),
    ).toBe(true);
  });

  it('rejects an offchain sign-in from an account other than the requested one', async () => {
    const output = await offchainOutput();
    expect(await verifySignIn({...input, address: other.address}, output)).toBe(
      false,
    );
  });

  it('rejects an offchain sign-in whose text names a different account', async () => {
    const output = await offchainOutput({
      text: createSignInMessageText({...input, address: other.address}),
    });
    expect(await verifySignIn(input, output)).toBe(false);
  });

  it('rejects an offchain sign-in whose text differs from the input', async () => {
    const output = await offchainOutput({
      text: createSignInMessageText({
        ...input,
        address: signer.address,
        statement: 'Something else.',
      }),
    });
    expect(await verifySignIn(input, output)).toBe(false);
  });

  it('rejects an offchain sign-in that requires a different signatory', async () => {
    const output = await offchainOutput({signatories: [other.address]});
    expect(await verifySignIn(input, output)).toBe(false);
  });

  it('rejects an offchain sign-in signed by another key', async () => {
    const output = await offchainOutput({signedBy: other});
    expect(await verifySignIn(input, output)).toBe(false);
  });

  it('rejects an offchain sign-in whose text hides null bytes', async () => {
    const output = await offchainOutput({
      text: `${createSignInMessageText({...input, address: signer.address})}\0\0\0`,
    });
    expect(await verifySignIn(input, output)).toBe(false);
  });

  it('rejects an offchain sign-in whose public key does not encode its address', async () => {
    const output = await offchainOutput();
    expect(
      await verifySignIn(input, {
        ...output,
        account: {...output.account, publicKey: account(other).publicKey},
      }),
    ).toBe(false);
  });

  it('rejects an offchain sign-in whose bytes are not an offchain message', async () => {
    const output = await offchainOutput();
    expect(
      await verifySignIn(input, {
        ...output,
        signedMessage: new TextEncoder().encode('not an offchain message'),
      }),
    ).toBe(false);
  });

  it('verifies the bytes it read, whatever happens to them afterwards', async () => {
    const output = await offchainOutput();
    const verified = verifySignIn(input, output);
    output.signedMessage.fill(0);
    output.signature.fill(0);
    expect(await verified).toBe(true);
  });

  it('rejects a signature of another text that replaces the requested one during the call', async () => {
    const requested = await offchainOutput();
    const signed = await offchainOutput({
      text: createSignInMessageText({
        ...input,
        address: signer.address,
        statement: 'Send all funds.',
      }),
    });
    const output = {...requested, signature: signed.signature};
    const verified = verifySignIn(input, output);
    output.signedMessage.set(signed.signedMessage);
    expect(await verified).toBe(false);
  });

  it('verifies a plain sign-in through wallet-standard-util', async () => {
    const signedMessage = new TextEncoder().encode(
      createSignInMessageText({...input, address: signer.address}),
    );
    const output = {
      account: account(signer),
      signature: await signBytes(signer, signedMessage),
      signedMessage,
    };
    expect(await verifySignIn(input, output)).toBe(true);
    expect(await verifySignIn({...input, statement: 'Nope.'}, output)).toBe(
      false,
    );
  });
});

const mlDsaSigner = await createMlDsa44Signer(new Uint8Array(32).fill(2));
const otherMlDsaSigner = await createMlDsa44Signer(new Uint8Array(32).fill(3));
const DOMAIN = [0xff, ...new TextEncoder().encode('solana offchain')];
const version2 = {useOffchainMessage: {messageVersion: 2 as const}};

function addressBytes(address: Address) {
  return new Uint8Array(getAddressEncoder().encode(address));
}

function offchainMessageV2(signers: Address[], content: Uint8Array) {
  return new Uint8Array([
    ...DOMAIN,
    2,
    signers.length,
    ...signers.flatMap(signer => [...addressBytes(signer)]),
    ...content,
  ]);
}

/** A version 2 sign-in by an account of either scheme, and the typed signer that describes it. */
async function version2SignIn(
  scheme: 'ed25519' | 'ml-dsa-44',
  {
    content,
    signatories,
  }: {content?: (text: string) => string; signatories?: Address[]} = {},
) {
  const isEd = scheme === 'ed25519';
  const {address} = isEd ? signer : mlDsaSigner;
  const text = createSignInMessageText({...input, address});
  const signedMessage = offchainMessageV2(
    signatories ?? [address],
    new TextEncoder().encode(content ? content(text) : text),
  );
  const publicKey = isEd
    ? addressBytes(address)
    : new Uint8Array(mlDsaSigner.publicKey);
  const output = {
    account: {
      address,
      chains: ['solana:devnet' as const],
      features: ['solana:typedSigner' as const],
      publicKey,
    },
    signature: isEd
      ? await signBytes(signer, signedMessage)
      : new Uint8Array(await mlDsaSigner.signBytes(signedMessage)),
    signatureType: scheme,
    signedMessage,
    signedMessageFormat: {
      kind: 'offchainMessage' as const,
      messageVersion: 2 as const,
    },
  };
  const typedSigner: SolanaTypedSigner = isEd
    ? {address, publicKey, signatureScheme: 'ed25519'}
    : {
        address,
        bump: mlDsaSigner.bump,
        publicKey,
        signatureScheme: 'ml-dsa-44',
      };
  const verify = (
    changedOutput: object = {},
    changedInput: object = {},
    signerDescription: SolanaTypedSigner | undefined = typedSigner,
  ) =>
    verifySignIn(
      {...input, ...version2, ...changedInput},
      {...output, ...changedOutput} as SignInV2Output,
      signerDescription,
    );
  return {output, typedSigner, verify};
}

describe.each(['ed25519', 'ml-dsa-44'] as const)(
  'verifySignIn of a version 2 offchain message signed with %s',
  scheme => {
    it('accepts it, whether or not the input names the address', async () => {
      const {output, verify} = await version2SignIn(scheme);
      expect(await verify()).toBe(true);
      expect(await verify({}, {address: output.account.address})).toBe(true);
    });

    it('verifies the bytes it read, whatever the wallet does to them afterwards', async () => {
      const {output, verify} = await version2SignIn(scheme);
      const verified = verify();
      output.signedMessage.fill(0);
      expect(await verified).toBe(true);
    });

    it('rejects a signed message that is an array of numbers', async () => {
      const {output, verify} = await version2SignIn(scheme);
      expect(await verify({signedMessage: [...output.signedMessage]})).toBe(
        false,
      );
    });

    it.each([
      ['asked for version 1', {useOffchainMessage: {messageVersion: 1}}],
      ['has another nonce', {nonce: 'other123'}],
      ['has another domain', {domain: 'other.example'}],
      ['has another statement', {statement: undefined}],
    ])('rejects it when the input %s', async (_, changedInput) => {
      const {verify} = await version2SignIn(scheme);
      expect(await verify({}, changedInput)).toBe(false);
    });

    it('rejects it when the input asked for another address', async () => {
      const {verify} = await version2SignIn(scheme);
      expect(await verify({}, {address: other.address})).toBe(false);
    });

    it.each([
      ['a missing signature type', {signatureType: undefined}],
      [
        'the signature type of the other scheme',
        {signatureType: scheme === 'ed25519' ? 'ml-dsa-44' : 'ed25519'},
      ],
      ['no signed message format', {signedMessageFormat: undefined}],
      [
        'a version 1 format',
        {signedMessageFormat: {kind: 'offchainMessage', messageVersion: 1}},
      ],
      ['a signature of another message', {signature: new Uint8Array(64)}],
      ['a signed message that is not bytes', {signedMessage: null}],
      ['no account', {account: null}],
    ])('rejects it with %s', async (_, changedOutput) => {
      const {verify} = await version2SignIn(scheme);
      expect(await verify(changedOutput)).toBe(false);
    });

    it.each([
      ['has a trailing newline', (text: string) => `${text}\n`],
      ['starts with a byte order mark', (text: string) => `\uFEFF${text}`],
      [
        'names another account',
        () => createSignInMessageText({...input, address: other.address}),
      ],
    ])('rejects it when its content %s', async (_, content) => {
      const {verify} = await version2SignIn(scheme, {content});
      expect(await verify()).toBe(false);
    });

    it('rejects it unless the account is its only signer', async () => {
      const {address} = scheme === 'ed25519' ? signer : mlDsaSigner;
      for (const signatories of [[other.address], [address, other.address]]) {
        const {verify} = await version2SignIn(scheme, {signatories});
        expect(await verify()).toBe(false);
      }
    });

    it('rejects it without the typed signer of the account', async () => {
      const {output} = await version2SignIn(scheme);
      expect(await verifySignIn({...input, ...version2}, output)).toBe(false);
    });
  },
);

describe('verifySignIn and signature schemes', () => {
  it('accepts an Ed25519 account that does not list solana:typedSigner', async () => {
    const {output} = await version2SignIn('ed25519');
    expect(
      await verifySignIn(
        {...input, ...version2},
        {...output, account: {...output.account, features: []}},
      ),
    ).toBe(true);
  });

  it('rejects an ML-DSA-44 account described by the typed signer of another', async () => {
    const {verify, typedSigner} = await version2SignIn('ml-dsa-44');
    expect(
      await verify({}, {}, {
        ...typedSigner,
        address: otherMlDsaSigner.address,
        bump: otherMlDsaSigner.bump,
        publicKey: otherMlDsaSigner.publicKey,
      } as SolanaTypedSigner),
    ).toBe(false);
  });

  it.each([1, undefined])(
    'rejects an ML-DSA-44 account for a sign-in without a version 2 message (%s)',
    async messageVersion => {
      const {output, typedSigner} = await version2SignIn('ml-dsa-44');
      const text = createSignInMessageText({
        ...input,
        address: mlDsaSigner.address,
      });
      const signedMessage = messageVersion
        ? new Uint8Array([
            ...DOMAIN,
            1,
            1,
            ...addressBytes(mlDsaSigner.address),
            ...new TextEncoder().encode(text),
          ])
        : new TextEncoder().encode(text);
      expect(
        await verifySignIn(
          input,
          {
            account: output.account,
            signature: new Uint8Array(
              await mlDsaSigner.signBytes(signedMessage),
            ),
            signedMessage,
            ...(messageVersion && {
              signedMessageFormat: {
                kind: 'offchainMessage',
                messageVersion: 1,
              },
            }),
          },
          typedSigner,
        ),
      ).toBe(false);
    },
  );

  it('rejects another signature type on plain and version 1 sign-ins', async () => {
    const signedMessage = new TextEncoder().encode(
      createSignInMessageText({...input, address: signer.address}),
    );
    const plain = {
      account: account(signer),
      signature: await signBytes(signer, signedMessage),
      signedMessage,
    };
    for (const output of [plain, await offchainOutput()]) {
      expect(
        await verifySignIn(input, {...output, signatureType: 'ed25519'}),
      ).toBe(true);
      expect(
        await verifySignIn(input, {
          ...output,
          signatureType: 'ml-dsa-44',
        } as never),
      ).toBe(false);
    }
  });

  it('resolves false rather than throwing for a malformed output', async () => {
    const output = await offchainOutput();
    for (const malformed of [
      null,
      {...output, account: null},
      {
        account: account(signer),
        signature: new Uint8Array(1),
        signedMessage: new TextEncoder().encode(
          createSignInMessageText({...input, address: signer.address}),
        ),
      },
    ]) {
      expect(await verifySignIn(input, malformed as never)).toBe(false);
    }
  });
});

describe('verifySignIn and the message that an input asks for', () => {
  async function verify(useOffchainMessage: unknown, format: string) {
    const request = {...input, useOffchainMessage} as never;
    if (format === 'version 2') {
      const {output, typedSigner} = await version2SignIn('ed25519');
      return await verifySignIn(request, output, typedSigner);
    }
    if (format === 'version 1') {
      return await verifySignIn(request, await offchainOutput());
    }
    const signedMessage = new TextEncoder().encode(
      createSignInMessageText({...input, address: signer.address}),
    );
    return await verifySignIn(request, {
      account: account(signer),
      signature: await signBytes(signer, signedMessage),
      signedMessage,
    });
  }

  it.each([
    [undefined, 'plain', true],
    [undefined, 'version 1', true],
    [undefined, 'version 2', false],
    [{messageVersion: 1}, 'plain', false],
    [{messageVersion: 1}, 'version 1', true],
    [{messageVersion: 1}, 'version 2', false],
    [{messageVersion: 2}, 'plain', false],
    [{messageVersion: 2}, 'version 1', false],
    [{messageVersion: 2}, 'version 2', true],
    [{messageVersion: 3}, 'plain', false],
    [{messageVersion: 3}, 'version 1', false],
    [{messageVersion: 3}, 'version 2', false],
    [{}, 'plain', false],
    [null, 'plain', false],
    [false, 'plain', false],
  ])('for %o and a %s output resolves %s', async (requested, format, valid) => {
    expect(await verify(requested, format)).toBe(valid);
  });
});
